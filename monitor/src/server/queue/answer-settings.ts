// The monitor's reader of the answer settings: whether the owner may answer a waiting permission prompt from the Queue
// page, at which level, and with which unlock keys. It only reads and judges, and whatever it cannot vouch for reads as off.
// The form, and what every reader judges, stand in the header of hooks/lib/permission-answer.sh.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { userInfo } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { z } from "zod";

const execFileAsync = promisify(execFile);

const SETTINGS = {
  FILE: "/private/etc/glass-atrium/answer-settings",
  FOLDERS: ["/", "/private", "/private/etc", "/private/etc/glass-atrium"],
  SYSTEM_UID: 0,
  MAX_BYTES: 8192,
} as const;

const HALF = {
  /** under the account's home folder */
  FOLDER: ".glass-atrium/data/queue-answer",
  SWITCH: "switch",
  HOST_CHECK: "host-check-switch",
  BYTES: 65,
  FORM: /^([0-9a-f]{64})\n$/,
} as const;

// ls: the monitor's own file functions show no access list
const LISTING = {
  PROGRAM: "/bin/ls",
  // macOS: -e gives each access list entry a line of its own, since an attribute's @ hides the + that would mark them
  FLAGS: process.platform === "darwin" ? "-lden" : "-ldn",
  ENV: { LC_ALL: "C" },
  TIMEOUT_MS: 2_000,
} as const;

// one listed line's mode field; an access list entry's own line, and the + that marks one, fit none of these
const MODE = {
  FOLDER: /^d[r-][w-][xsS-][r-]-[xsS-][r-]-[xtT-][@.]?$/,
  FILE: /^-[r-][w-][xsS-][r-]-[xsS-][r-]-[xtT-][@.]?$/,
  HALF: /^-[r-][w-][x-]------[@.]?$/,
} as const;

const TEXT_FORM = new RegExp(
  "^version=(?<version>.*)\nport=(?<port>.*)\nlevel=(?<level>.*)\nswitch=(?<switch>.*)\n" +
    "(?:host-check-date=(?<checkDate>.*)\nhost-check-files=(?<checkFiles>.*)\nhost-check-switch=(?<checkSwitch>.*)\n)?" +
    "(?<keys>(?:key=.*\n)*)end\n$",
);

const KEY_ID_BYTES = { MIN: 16, MAX: 1023 } as const;
// a P-256 SubjectPublicKeyInfo up to the mark of the uncompressed point, whose 64 bytes follow
const PUBLIC_KEY = { HEAD: Buffer.from("3059301306072a8648ce3d020106082a8648ce3d03010703420004", "hex"), BYTES: 91 } as const;

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const keyId = z.string().refine((text) => {
  const bytes = getCanonicalBytes(text, "base64url");
  return bytes !== null && bytes.length >= KEY_ID_BYTES.MIN && bytes.length <= KEY_ID_BYTES.MAX;
});
const publicKey = z.string().refine((text) => {
  const bytes = getCanonicalBytes(text, "base64");
  return bytes?.length === PUBLIC_KEY.BYTES && bytes.subarray(0, PUBLIC_KEY.HEAD.length).equals(PUBLIC_KEY.HEAD);
});
const answerKey = z.tuple([z.enum(["pending", "active"]), keyId, publicKey]).transform(([state, id, key]) => ({ state, id, publicKey: key }));

const settingsSchema = z.strictObject({
  version: z.literal("1"),
  port: z
    .string()
    .regex(/^[1-9][0-9]{0,4}$/)
    .transform(Number)
    .pipe(z.int().max(65_535)),
  level: z.enum(["deny", "deny-and-allow"]),
  switchDigest: digest,
  // the years 2000 to 2099
  hostCheck: z.strictObject({ date: z.iso.date().startsWith("20"), filesDigest: digest, switchDigest: digest }).nullable(),
  keys: z.array(answerKey).refine((keys) => new Set(keys.map((key) => key.id)).size === keys.length),
});

export type AnswerKey = z.output<typeof answerKey>;

export interface AnswerSettingsOn {
  readonly level: "deny" | "deny-and-allow";
  /** the monitor's port as the file states it; it has no default */
  readonly port: number;
  readonly keys: readonly AnswerKey[];
  /** the day the check after a host update was switched on and the digest of its files; null = the check is off */
  readonly hostCheck: { readonly date: string; readonly filesDigest: string } | null;
}

export type AnswerSettings = { readonly level: "off" } | AnswerSettingsOn;

export interface AnswerSettingsSource {
  readonly uid: { readonly system: number; readonly account: number };
  /** every folder from / down to the file */
  readonly folders: readonly string[];
  readonly file: string;
  /** the folder of the account's two halves */
  readonly halves: string;
}

const OFF: AnswerSettings = { level: "off" };

/** The settings by their fixed path. Takes no argument and reads no environment variable; never rejects. */
export async function getAnswerSettings(): Promise<AnswerSettings> {
  const source = getAnswerSettingsSource();
  return source === null ? OFF : await getAnswerSettingsFrom(source);
}

/**
 * What getAnswerSettings reads.
 * @returns null where the settings always read as off: any system but macOS, an account without a home folder
 */
export function getAnswerSettingsSource(): AnswerSettingsSource | null {
  const account = process.platform === "darwin" ? getAccount() : null;
  if (account === null) return null;
  return {
    uid: { system: SETTINGS.SYSTEM_UID, account: account.uid },
    folders: SETTINGS.FOLDERS,
    file: SETTINGS.FILE,
    halves: path.join(account.home, HALF.FOLDER),
  };
}

/** The judgement itself, on the source it is given. For getAnswerSettings and the suite alone. */
export async function getAnswerSettingsFrom(source: AnswerSettingsSource): Promise<AnswerSettings> {
  const { uid, folders, file, halves } = source;
  if ((await getListedSize(uid.system, MODE.FOLDER, folders)) === null) return OFF;
  const text = await getSafeText(uid.system, MODE.FILE, SETTINGS.MAX_BYTES, file);
  const settings = text === null ? null : getParsedSettings(text);
  if (settings === null || !(await isHalfMatching(uid.account, path.join(halves, HALF.SWITCH), settings.switchDigest))) return OFF;
  const { level, port, keys, hostCheck } = settings;
  const isCheckOn = hostCheck !== null && (await isHalfMatching(uid.account, path.join(halves, HALF.HOST_CHECK), hostCheck.switchDigest));
  return { level, port, keys, hostCheck: isCheckOn ? { date: hostCheck.date, filesDigest: hostCheck.filesDigest } : null };
}

// userInfo reads the account database; os.homedir() would follow HOME, which a project can set
function getAccount(): { uid: number; home: string } | null {
  try {
    const { uid, homedir } = userInfo();
    return path.isAbsolute(homedir) ? { uid, home: homedir } : null;
  } catch {
    // no entry for the account → no half to match, which reads as off
    return null;
  }
}

/**
 * Size of the last path, once every path belongs to `uid`, fits the mode pattern and carries no access list entry.
 * @returns null when one of them does not, or cannot be listed
 */
async function getListedSize(uid: number, mode: RegExp, paths: readonly string[]): Promise<number | null> {
  const listing = await getListing(paths);
  if (listing === null) return null;
  const entries = listing.trimEnd().split("\n").map((line) => line.split(/ +/));
  const isSafe = entries.every(([modeField = "", , owner]) => mode.test(modeField) && owner === String(uid));
  return isSafe ? Number(entries.at(-1)?.[4]) : null;
}

async function getListing(paths: readonly string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(LISTING.PROGRAM, [LISTING.FLAGS, ...paths], { env: LISTING.ENV, timeout: LISTING.TIMEOUT_MS });
    return stdout;
  } catch {
    // an absent path is the ordinary switched-off state, and any other failure reads the same
    return null;
  }
}

/** The whole file, one character per byte; null when it is not safe, is larger than `maxBytes` or changes size meanwhile. */
async function getSafeText(uid: number, mode: RegExp, maxBytes: number, file: string): Promise<string | null> {
  const size = await getListedSize(uid, mode, [file]);
  if (size === null || size > maxBytes) return null;
  const bytes = await getFirstBytes(file, maxBytes + 1);
  return bytes?.length === size ? bytes.toString("latin1") : null;
}

async function getFirstBytes(file: string, count: number): Promise<Buffer | null> {
  try {
    // a link or a pipe put in place after the listing is neither followed nor waited for
    await using handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(count), 0, count, 0);
    return buffer.subarray(0, bytesRead);
  } catch {
    // unreadable reads as off, like every other state the reader cannot vouch for
    return null;
  }
}

function getParsedSettings(text: string): z.output<typeof settingsSchema> | null {
  const fields = TEXT_FORM.exec(text)?.groups;
  if (fields === undefined) return null;
  const { version, port, level, checkDate, checkFiles, checkSwitch, keys = "" } = fields;
  const parsed = settingsSchema.safeParse({
    version,
    port,
    level,
    switchDigest: fields.switch,
    hostCheck: checkDate === undefined ? null : { date: checkDate, filesDigest: checkFiles, switchDigest: checkSwitch },
    keys: Array.from(keys.matchAll(/^key=(.*)$/gm), ([, value = ""]) => value.split(" ")),
  });
  return parsed.success ? parsed.data : null;
}

/** The bytes `text` stands for; null unless it is their one canonical spelling. */
function getCanonicalBytes(text: string, encoding: "base64" | "base64url"): Buffer | null {
  const bytes = Buffer.from(text, encoding);
  return bytes.toString(encoding) === text ? bytes : null;
}

async function isHalfMatching(uid: number, file: string, expected: string): Promise<boolean> {
  const value = HALF.FORM.exec((await getSafeText(uid, MODE.HALF, HALF.BYTES, file)) ?? "")?.[1];
  return value !== undefined && createHash("sha256").update(value, "latin1").digest("hex") === expected;
}
