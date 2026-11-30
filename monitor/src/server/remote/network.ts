// Trusted-network guard for the remote listener: an accident guard against opening on a café Wi-Fi, not authentication.
// Identity = default gateway IP + its ARP hardware address, from arp or configd (the Wi-Fi name is redacted without a Location grant).

import { type ExecFileException, execFile } from "node:child_process";
import { promisify } from "node:util";

import { putChildStdin } from "../child-stdin.js";

const execFileAsync = promisify(execFile);

/** Runs a fixed binary with a fixed argv and optional stdin, no shell. Injected so tests never read the real network. */
export type CommandRunner = (file: string, args: readonly string[], input?: string) => Promise<string>;

export interface NetworkIdentity {
  readonly gateway: string;
  /** Lower-case, each octet zero-padded → the form the trusted list stores. */
  readonly hardwareAddress: string;
  readonly interface: string;
}

export interface TrustedNetwork {
  readonly gateway: string;
  readonly hardwareAddress: string;
}

/** What the Mac's link to the router is, as the confirm words name it; unknown → words that name no link. */
export type NetworkLink = "wifi" | "wired" | "unknown";

export type ListenReason = "trusted" | "disabled" | "identity_unreadable" | "untrusted" | "address_not_private";

export interface ListenDecision {
  readonly open: boolean;
  readonly reason: ListenReason;
}

/** How a command failed: facts only, never its output → safe to log. An exit's code is the spawn error code when the binary never ran. */
export type CommandFailure =
  | { readonly kind: "timeout"; readonly elapsedMs: number; readonly limitMs: number }
  | { readonly kind: "exit"; readonly exitCode: number | string | null; readonly signal: string | null };

export class CommandError extends Error {
  constructor(readonly failure: CommandFailure) {
    super(`command failed: ${failure.kind}`);
    this.name = "CommandError";
  }
}

export type NetworkReadName = "route" | "LocalHostName" | "Global" | "Service";

export type NetworkReadFailure = CommandFailure & { readonly read: NetworkReadName };

/** A trigger read whose command failed → the listener closes as identity_unreadable, naming the read. */
export class NetworkReadError extends Error {
  constructor(readonly failure: NetworkReadFailure) {
    super(`network read ${failure.read} failed: ${failure.kind}`);
    this.name = "NetworkReadError";
  }
}

const COMMAND = {
  ROUTE: "/sbin/route",
  ARP: "/usr/sbin/arp",
  SCUTIL: "/usr/sbin/scutil",
  ENV: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" },
  TIMEOUT_MS: 2_000,
} as const;

const IPV4_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** @throws CommandError on a timeout, a non-zero exit or a failed spawn → its facts only, never the argv or the output */
export const runCommand: CommandRunner = async (file, args, input) => {
  const startedAt = Date.now();
  const pending = execFileAsync(file, [...args], { env: COMMAND.ENV, timeout: COMMAND.TIMEOUT_MS });
  // exit code and stdout still decide the result → an unread input parses to nothing → closed
  putChildStdin(pending.child, input ?? "", { fields: { file }, message: "command stdin not written: child closed its input" });
  try {
    const { stdout } = await pending;
    return stdout;
  } catch (error) {
    throw new CommandError(getCommandFailure(error, Date.now() - startedAt));
  }
};

function getCommandFailure(error: unknown, elapsedMs: number): CommandFailure {
  // execFile rejects with an ExecFileException → killed with no exit code is its own timeout
  const facts = error instanceof Error ? (error as ExecFileException) : undefined;
  if (facts?.killed === true && facts.code === null) return { kind: "timeout", elapsedMs, limitMs: COMMAND.TIMEOUT_MS };
  return { kind: "exit", exitCode: facts?.code ?? null, signal: facts?.signal ?? null };
}

/**
 * @returns null when the reads name no usable identity → the caller keeps the listener closed
 * @throws NetworkReadError when a trigger read's command fails (arp excepted: configd stands in for it)
 */
export async function getNetworkIdentity(run: CommandRunner = runCommand): Promise<NetworkIdentity | null> {
  const route = await getReadOutput("route", run(COMMAND.ROUTE, ["-n", "get", "default"]));
  const gateway = /^\s*gateway:\s*(\S+)\s*$/m.exec(route)?.[1];
  const networkInterface = /^\s*interface:\s*(\S+)\s*$/m.exec(route)?.[1];
  if (gateway === undefined || networkInterface === undefined || !IPV4_PATTERN.test(gateway)) return null;
  const arp = await run(COMMAND.ARP, ["-n", gateway]).catch(() => "");
  const hardwareAddress =
    getArpHardwareAddress(arp, gateway, networkInterface) ??
    (await getConfigdHardwareAddress(run, gateway, networkInterface));
  return hardwareAddress === null ? null : { gateway, hardwareAddress, interface: networkInterface };
}

/**
 * The Mac's Bonjour name (`<LocalHostName>.local`, lower-case) → the name a device types; null when unusable.
 * @throws NetworkReadError when the command fails
 */
export async function getLocalHostName(run: CommandRunner = runCommand): Promise<string | null> {
  const name = (await getReadOutput("LocalHostName", run(COMMAND.SCUTIL, ["--get", "LocalHostName"]))).trim().toLowerCase();
  // a DNS label only → the value lands in the Host allowlist and the page origin
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name) ? `${name}.local` : null;
}

// a command failure gains the name of its read; any other rejection passes unchanged
async function getReadOutput(read: NetworkReadName, command: Promise<string>): Promise<string> {
  try {
    return await command;
  } catch (error) {
    if (error instanceof CommandError) throw new NetworkReadError({ read, ...error.failure });
    throw error;
  }
}

/**
 * configd's setup record of the primary service's port: `Hardware : AirPort` → Wi-Fi, `Ethernet` → wired.
 * - `Type` reads Ethernet for Wi-Fi too → never the signal
 * - Match required: the port's device is the route's interface
 */
export async function getNetworkLink(networkInterface: string, run: CommandRunner = runCommand): Promise<NetworkLink> {
  try {
    const serviceId = await getPrimaryServiceId(run);
    if (serviceId === null) return "unknown";
    const port = await run(COMMAND.SCUTIL, [], `show Setup:/Network/Service/${serviceId}/Interface\nquit\n`);
    if (/^\s*DeviceName : (\S+)\s*$/m.exec(port)?.[1] !== networkInterface) return "unknown";
    return LINK_BY_HARDWARE.get(/^\s*Hardware : (\S+)\s*$/m.exec(port)?.[1] ?? "") ?? "unknown";
  } catch {
    return "unknown";
  }
}

const LINK_BY_HARDWARE: ReadonlyMap<string, NetworkLink> = new Map([
  ["AirPort", "wifi"],
  ["Ethernet", "wired"],
]);

export function getListenDecision(input: {
  readonly enabled: boolean;
  readonly identity: NetworkIdentity | null;
  readonly trusted: readonly TrustedNetwork[];
  readonly address: string | null;
}): ListenDecision {
  if (!input.enabled) return { open: false, reason: "disabled" };
  if (input.identity === null) return { open: false, reason: "identity_unreadable" };
  if (!isTrustedNetwork(input.trusted, input.identity)) return { open: false, reason: "untrusted" };
  if (input.address === null || !isPrivateIPv4(input.address)) return { open: false, reason: "address_not_private" };
  return { open: true, reason: "trusted" };
}

export function isTrustedNetwork(trusted: readonly TrustedNetwork[], identity: NetworkIdentity): boolean {
  return trusted.some(
    (network) => network.gateway === identity.gateway && getNormalizedHardwareAddress(network.hardwareAddress) === identity.hardwareAddress,
  );
}

/** RFC 1918 only: 10/8, 172.16/12, 192.168/16. */
export function isPrivateIPv4(address: string): boolean {
  const match = IPV4_PATTERN.exec(address);
  if (match === null) return false;
  const octets = match.slice(1).map(Number);
  if (octets.some((octet) => octet > 255)) return false;
  const [first, second] = octets as [number, number, number, number];
  return first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
}

// `? (192.168.45.1) at 50:e:a5:7:1c:f2 on en1 ifscope [ethernet]` → the entry must name this gateway on this interface
function getArpHardwareAddress(output: string, gateway: string, networkInterface: string): string | null {
  for (const line of output.split("\n")) {
    const match = /\((\S+)\) at (\S+) on (\S+)/.exec(line);
    if (match === null || match[1] !== gateway || match[3] !== networkInterface) continue;
    const address = getNormalizedHardwareAddress(match[2] ?? "");
    if (address !== null) return address;
  }
  return null;
}

/**
 * configd's record of the primary service's router → the same ARP-resolved address, kept by the system.
 * - Homebrew node (the LaunchAgent's binary) → arp "no entry" for a gateway platform binaries see
 * - configd over IPC, not the network → readable there
 * - Match required: this gateway on this interface
 */
async function getConfigdHardwareAddress(run: CommandRunner, gateway: string, networkInterface: string): Promise<string | null> {
  const serviceId = await getPrimaryServiceId(run);
  if (serviceId === null) return null;
  const service = await getReadOutput("Service", run(COMMAND.SCUTIL, [], `show State:/Network/Service/${serviceId}/IPv4\nquit\n`));
  if (/^\s*InterfaceName : (\S+)\s*$/m.exec(service)?.[1] !== networkInterface) return null;
  const signature = /IPv4\.Router=([^;\s]+);IPv4\.RouterHardwareAddress=([0-9A-Fa-f:]+)/.exec(service);
  return signature?.[1] === gateway ? getNormalizedHardwareAddress(signature[2] ?? "") : null;
}

// an id only → the value is spliced into the next scutil script
async function getPrimaryServiceId(run: CommandRunner): Promise<string | null> {
  const global = await getReadOutput("Global", run(COMMAND.SCUTIL, [], "show State:/Network/Global/IPv4\nquit\n"));
  return /^\s*PrimaryService : ([0-9A-Fa-f-]{1,64})\s*$/m.exec(global)?.[1] ?? null;
}

/** Lower-case, each octet zero-padded; null unless six hex octets. */
export function getNormalizedHardwareAddress(text: string): string | null {
  const octets = text.toLowerCase().split(":");
  if (octets.length !== 6 || octets.some((octet) => !/^[0-9a-f]{1,2}$/.test(octet))) return null;
  return octets.map((octet) => octet.padStart(2, "0")).join(":");
}
