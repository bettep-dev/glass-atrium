// The key pair the monitor signs its push messages with: one owner-only file, made once and never written over.
// SECURITY: the private key leaves this file only as a signer → no function returns it, and a refusal or an error is a fixed
// code. A file that fails a check stays as it is: the owner moves it away, nothing replaces it.

import { execFile } from "node:child_process";
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign as createSignature, verify } from "node:crypto";
import { type Stats, constants } from "node:fs";
import { type FileHandle, lstat, mkdir, open, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { errnoCode, getErrorFacts } from "../errno.js";
import { readExecFileFailure } from "../exec-failure.js";
import { logger } from "../logger.js";
import { TurnLine } from "../turn-line.js";
import { PUSH, type PushTransactions, deleteForNewKey } from "./push-subscriptions.js";

/** Fixed places → no request, config key or environment variable moves the key; `DIR` is handed in, so no test can reach it unasked. */
export const PUSH_KEY = {
  DIR: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "data", "web-push"),
  FILE: "signing.key",
  /** `excluded` or `exclusion_failed`: how the one try to keep the folder out of Time Machine ended; no file → it has not ended */
  BACKUP_STATE_FILE: "backup-state",
} as const;

const FORM = { SIGNATURE: "ieee-p1363", FILE_BYTES_MAX: 1024 } as const;
// no link is followed; a pipe opens at once instead of waiting for a writer
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const RIGHTS_OF_OTHERS = 0o077;
const PAIR_PROBE = Buffer.from("push key pair");
// the tool marks the folder at once but ends some ten seconds later
const TIME_MACHINE = { TOOL: "/usr/bin/tmutil", ENV: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, TIMEOUT_MS: 60_000 } as const;

export type PushKeyRefusal = `${"folder" | "file"}_${"type" | "owner" | "mode"}` | "file_links" | "file_size" | "file_form" | "unreadable";

type Refused = { readonly state: "refused"; readonly reason: PushKeyRefusal };

/** `absent`: no file is there, so a creation may make one · `refused`: a file or its folder failed a check, nothing is sent. */
export type PushKeyState<Held> = { readonly state: "ready"; readonly key: Held } | { readonly state: "absent" } | Refused;

/** The sender's hold on the pair. */
export interface PushSigner {
  /** the uncompressed point in base64url, as a browser takes it when it subscribes */
  readonly publicKey: string;
  /** ECDSA with SHA-256, both halves side by side, as a signed token carries it */
  sign(data: Uint8Array): Buffer;
}

/** The key file could not be made; the file system's code alone, because its message names the path. */
export class PushKeyError extends Error {
  constructor(cause: unknown) {
    super(`push key file not made: ${errnoCode(cause) ?? "without a code"}`);
    this.name = "PushKeyError";
  }
}

/** For the sender alone; every call reads and checks the file again, so a file moved away or damaged stops the next send. */
export function getPushSigner(dir: string): Promise<PushKeyState<PushSigner>> {
  return runInTurn(() => readSigner(dir));
}

export function getPushPublicKey(dir: string): Promise<PushKeyState<string>> {
  return runInTurn(() => readPublicKey(dir));
}

/**
 * Makes the pair when no file exists, and otherwise answers what is there → only for the owner's own press.
 * Every stored subscription goes first: each is bound to the pair that is gone, and a failed deletion or audit row leaves no new key behind.
 * @param actor - who pressed, as the audit row names it
 * @param exclude - started before the key is written and not waited for; must not reject
 * @throws PushStoreError when the deletion or its audit row fails · PushKeyError when the file cannot be written
 */
export function createPushKey(
  db: PushTransactions,
  dir: string,
  actor: string,
  exclude: (dir: string) => Promise<void> = setBackupExclusion,
): Promise<PushKeyState<string>> {
  return runInTurn(async () => {
    const found = await readPublicKey(dir);
    if (found.state !== "absent") return found;
    await runOnDisk(() => mkdir(dir, { recursive: true, mode: 0o700 }));
    void exclude(dir);
    const deleted = await deleteForNewKey(db, actor);
    await runOnDisk(() => putKeyFile(path.join(dir, PUSH_KEY.FILE)));
    logger.info({ deleted }, "push_key_created");
    return readPublicKey(dir);
  });
}

/** Takes the folder out of Time Machine and leaves the outcome beside the key; never rejects, a failure stops nothing. */
export async function setBackupExclusion(dir: string, run: (file: string, args: readonly string[]) => Promise<unknown> = runTool): Promise<void> {
  const state = await run(TIME_MACHINE.TOOL, ["addexclusion", dir]).then(
    () => "excluded",
    (error: unknown) => {
      logger.warn({ exitCode: readExecFileFailure(error).code }, "push_key_backup_exclusion_failed");
      return "exclusion_failed";
    },
  );
  try {
    await writeFile(path.join(dir, PUSH_KEY.BACKUP_STATE_FILE), `${state}\n`, { mode: 0o600 });
  } catch (error) {
    logger.warn(getErrorFacts(error), "push_key_backup_state_not_written");
  }
}

function runTool(file: string, args: readonly string[]): Promise<unknown> {
  return promisify(execFile)(file, [...args], { env: TIME_MACHINE.ENV, timeout: TIME_MACHINE.TIMEOUT_MS });
}

// one at a time → a second creation finds the first one's file, and no read meets half a key
const keyLine = new TurnLine(1);

async function runInTurn<R>(work: () => Promise<R>): Promise<R> {
  const giveBack = await keyLine.take();
  try {
    return await work();
  } finally {
    giveBack();
  }
}

async function runOnDisk(work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
  } catch (error) {
    throw new PushKeyError(error);
  }
}

async function putKeyFile(file: string): Promise<void> {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: PUSH.POINT.CURVE });
  // exclusive → a file that came up meanwhile, a link included, is neither written over nor through
  const handle = await open(file, "wx", 0o600);
  try {
    await handle.writeFile(privateKey.export({ type: "pkcs8", format: "pem" }));
    await handle.sync();
  } catch (error) {
    // half a key would be refused from then on
    await unlink(file);
    throw error;
  } finally {
    await handle.close();
  }
}

async function readPublicKey(dir: string): Promise<PushKeyState<string>> {
  const held = await readSigner(dir);
  return held.state === "ready" ? { state: "ready", key: held.key.publicKey } : held;
}

async function readSigner(dir: string): Promise<PushKeyState<PushSigner>> {
  try {
    const reason = getOwnerRefusal("folder", await lstat(dir));
    if (reason !== null) return { state: "refused", reason };
    const handle = await open(path.join(dir, PUSH_KEY.FILE), READ_FLAGS);
    try {
      return await readOpenFile(handle);
    } finally {
      await handle.close();
    }
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT") return { state: "absent" };
    return { state: "refused", reason: code === "ELOOP" ? "file_type" : "unreadable" };
  }
}

/** Judges the opened file itself → what is checked is what is read. */
async function readOpenFile(handle: FileHandle): Promise<PushKeyState<PushSigner>> {
  const stats = await handle.stat();
  const reason = getOwnerRefusal("file", stats) ?? getFileRefusal(stats);
  if (reason !== null) return { state: "refused", reason };
  const { buffer, bytesRead } = await handle.read(Buffer.alloc(FORM.FILE_BYTES_MAX), 0, FORM.FILE_BYTES_MAX, 0);
  const key = buildSigner(buffer.subarray(0, bytesRead));
  return key === null ? { state: "refused", reason: "file_form" } : { state: "ready", key };
}

function getOwnerRefusal(part: "folder" | "file", stats: Stats): PushKeyRefusal | null {
  if (!(part === "folder" ? stats.isDirectory() : stats.isFile())) return `${part}_type`;
  if (stats.uid !== process.getuid?.()) return `${part}_owner`;
  return (stats.mode & RIGHTS_OF_OTHERS) === 0 ? null : `${part}_mode`;
}

function getFileRefusal(stats: Stats): PushKeyRefusal | null {
  if (stats.nlink !== 1) return "file_links";
  return stats.size > FORM.FILE_BYTES_MAX ? "file_size" : null;
}

/** The private key lives in the signer's closure alone. @returns null when the text is no usable pair of this curve */
function buildSigner(pem: Buffer): PushSigner | null {
  try {
    const privateKey = createPrivateKey(pem);
    const publicKey = createPublicKey(privateKey);
    if (publicKey.asymmetricKeyDetails?.namedCurve !== PUSH.POINT.CURVE) return null;
    const sign = (data: Uint8Array): Buffer => createSignature("sha256", data, { key: privateKey, dsaEncoding: FORM.SIGNATURE });
    // a damaged file can still be read as a key whose halves do not belong together
    const isPair = verify("sha256", PAIR_PROBE, { key: publicKey, dsaEncoding: FORM.SIGNATURE }, sign(PAIR_PROBE));
    return isPair ? { publicKey: getPointText(publicKey), sign } : null;
  } catch {
    // the platform throws on text that is no key; its message may quote the text
    return null;
  }
}

function getPointText(publicKey: ReturnType<typeof createPublicKey>): string {
  const { x = "", y = "" } = publicKey.export({ format: "jwk" });
  return Buffer.concat([Buffer.of(PUSH.POINT.UNCOMPRESSED), Buffer.from(x, "base64url"), Buffer.from(y, "base64url")]).toString("base64url");
}
