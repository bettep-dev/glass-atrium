// Images on orders, report replies and decision answers, the owner's or a session's, and a session's text or PDF files: upload into
// the queue image folder under its uploader's pools, the file read back, the claim by one send, reply or answer, and the views.
// The folder is always passed in (routes/queue.ts, scheduler.ts) → no default root here.

import { randomUUID } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import type { Prisma, QueueImage, QueueImageType } from "../../generated/prisma/client.js";
import { assertPathInsideRoot } from "../clauded-docs/storage.js";
import { getPrisma } from "../db.js";
import { errnoCode } from "../errno.js";
import { QueueRequestError } from "./errors.js";
import { FILE_BYTES_MAX, getFileKind, getFileText, getLabelExtension, isPdf, isTextExtension } from "./file-format.js";
import { ANIMATION_MAX, type ImageFacts, PIXEL_MAX, getImageFacts, isWithinAnimationMax, isWithinPixelMax } from "./image-format.js";
import { assertTextsClean } from "./post-scan.js";

export const IMAGE_BYTES_MAX = 10 * 1024 * 1024;
/** An upload no send, reply or answer claimed within this window: refused by a send, deleted by the sweep. */
export const UNUSED_IMAGE_TTL_MS = 24 * 60 * 60 * 1000;
/**
 * Uploads inside the window that no claim took yet, each pool counted apart → neither a device nor a session can fill the disk before
 * the sweep, and session uploads never take room from the owner's.
 */
export const UNCLAIMED_IMAGES_MAX = {
  owner: { count: 50, bytes: 200 * 1024 * 1024 },
  perSession: { count: 16, bytes: 80 * 1024 * 1024 },
  allSessions: { count: 50, bytes: 200 * 1024 * 1024 },
} as const;
/** Every session byte kept, linked or unclaimed: linked images are never deleted → past it a session upload is refused. */
export const SESSION_IMAGES_BYTES_MAX = 2 * 1024 * 1024 * 1024;

const IMAGE_FORMATS = {
  png: { mime: "image/png", extension: "png" },
  jpeg: { mime: "image/jpeg", extension: "jpg" },
  webp: { mime: "image/webp", extension: "webp" },
  gif: { mime: "image/gif", extension: "gif" },
} as const;

// A session's files: never drawn, always served as a download; text is labelled plain UTF-8 whatever its own extension
const STORED_FORMATS = {
  ...IMAGE_FORMATS,
  text: { mime: "text/plain; charset=utf-8", extension: "txt" },
  pdf: { mime: "application/pdf", extension: "pdf" },
} as const satisfies Record<QueueImageType, { mime: string; extension: string }>;

const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(["png", "jpg", "jpeg", "webp", "gif"]);

/** A file scan reads up to FILE_BYTES_MAX.pdf → its own bound past SCAN.TIMEOUT_MS, under the client's own limit for an upload (scripts/lib/queue-ops.sh → QUEUE_UPLOAD_MAX_TIME_S, test-bound). */
export const FILE_SCAN_TIMEOUT_MS = 15_000;

/** Declared types the upload route parses: the four image types plus a type-less upload; the bytes alone decide. */
export const UPLOAD_CONTENT_TYPES = [...Object.values(IMAGE_FORMATS).map((format) => format.mime), "application/octet-stream"];

// control, format (bidi override) and lone-surrogate code points, quotes, slashes, backslashes → none reach a saved file name
const DOWNLOAD_NAME_REFUSED = /[\p{Cc}\p{Cf}\p{Cs}"'/\\]/gu;

const STORED_NAME_SHAPE = new RegExp(
  `^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\\.(?:${Object.values(STORED_FORMATS).map((format) => format.extension).join("|")})$`,
);

/** Images of an item, in the order sent: what the owner page reads. */
export const ITEM_IMAGES_ARGS = { orderBy: { position: "asc" }, include: { image: true } } as const satisfies Prisma.QueueItem$imagesArgs;

export interface ImageView {
  id: string;
  /** The uploader's file name, a label only. */
  name: string;
  type: QueueImageType;
  bytes: number;
  /** 0 for a session's text or PDF file, which is never drawn. */
  width: number;
  height: number;
  /** Whose upload: the owner's, or the session's that posted the item it is linked to. */
  uploader: "owner" | "session";
}

/** A session reads the owner's file itself → its absolute path. */
export interface SessionImageView extends ImageView {
  path: string;
}

/** A session's own upload on its item: the id and label it named, never a path. */
export type SessionUploadView = Pick<ImageView, "id" | "name">;

export interface ImageFile {
  bytes: Buffer;
  mime: string;
  /** Server-made: `<id>.<extension>`. */
  fileName: string;
  /** The label as a saved file name: see getDownloadName. */
  downloadName: string;
  /** An image may be shown inline; a text or PDF file is only ever sent as a download. */
  isDrawn: boolean;
}

type ImageLink = { image: QueueImage };

interface PoolUsage {
  count: number;
  bytes: number;
}

export function getQueueImageDir(gaRoot: string): string {
  return path.join(gaRoot, "data", "queue", "images");
}

/**
 * Stores one upload: type and pixel size from its bytes, file `<random id>.<extension>` (owner-only), then its row.
 * Room check + write + row under one transaction lock, shared by every pool → concurrent uploads cannot both pass a cap.
 * @param uploaderSessionId - null for the owner's upload; a session id is an accounting and claim partition, never a credential
 * @throws QueueRequestError 415 when the bytes hold none of the four image types
 * @throws QueueRequestError 422 image_too_large past the uploader's PIXEL_MAX · animation_too_large for a session's animation past ANIMATION_MAX
 * @throws QueueRequestError 404 unknown_session when the uploader names no registered session
 * @throws QueueRequestError 429 when the upload would pass its pool in UNCLAIMED_IMAGES_MAX
 * @throws QueueRequestError 409 session_images_total_full when a session upload would pass SESSION_IMAGES_BYTES_MAX
 */
export async function createImage(imageDir: string, bytes: Buffer, name: string, uploaderSessionId: string | null): Promise<ImageView> {
  const facts = getImageFacts(bytes);
  if (facts === null) throw new QueueRequestError(415, "unsupported_image", "only PNG, JPEG, WebP or GIF images are taken");
  assertWithinBounds(bytes, facts, uploaderSessionId === null ? "owner" : "session");
  return storeUpload(imageDir, bytes, name, uploaderSessionId, facts);
}

/**
 * Stores one session upload: an image as createImage takes it; any other bytes as the text file or PDF its label's extension names
 * (file-format.ts), held to that kind's bytes and size and passed through the install's secret scanner before anything is written.
 * @throws QueueRequestError 415 unsupported_image for a label with an image extension whose bytes are no image · unsupported_file for
 *   an extension outside the allowlist · file_content_mismatch when the bytes do not fit it
 * @throws QueueRequestError 422 file_too_large past FILE_BYTES_MAX · secret_match on a scanner match; 503 scan_unavailable
 * @throws QueueRequestError as createImage does, for an image or for the pools
 */
export async function createSessionUpload(imageDir: string, bytes: Buffer, name: string, uploaderSessionId: string, scannerPath: string): Promise<ImageView> {
  // a label naming an image type is held to the image rule → bytes that are no image keep createImage's own refusal
  if (getImageFacts(bytes) !== null || IMAGE_EXTENSIONS.has(getLabelExtension(name) ?? "")) return createImage(imageDir, bytes, name, uploaderSessionId);
  const kind = getFileKind(name);
  if (kind === null) {
    throw new QueueRequestError(415, "unsupported_file", "a session attaches PNG, JPEG, WebP or GIF images, text files (.txt, .md, .json, .csv, .log or source code) or a PDF");
  }
  if (bytes.length > FILE_BYTES_MAX[kind]) {
    throw new QueueRequestError(422, "file_too_large", `a ${kind === "pdf" ? "PDF" : "text file"} may be at most ${FILE_BYTES_MAX[kind] / 1024 / 1024} MiB`);
  }
  const text = kind === "text" ? getFileText(bytes) : isPdf(bytes) ? bytes.toString("latin1") : null;
  if (text === null || bytes.length === 0) {
    const rule = kind === "text" ? "a text file must be non-empty UTF-8 with no control characters but tab, form feed and line breaks" : "a .pdf file must hold a PDF";
    throw new QueueRequestError(415, "file_content_mismatch", rule);
  }
  await assertTextsClean(scannerPath, [text], "the file", { forms: kind === "pdf" ? "raw" : "every", timeoutMs: FILE_SCAN_TIMEOUT_MS, isFile: true });
  return storeUpload(imageDir, bytes, name, uploaderSessionId, { type: kind, width: 0, height: 0 });
}

// File `<random id>.<extension>` (owner-only), then its row; room check + write + row under one transaction lock shared by every pool
async function storeUpload(imageDir: string, bytes: Buffer, name: string, uploaderSessionId: string | null, facts: ImageFacts): Promise<ImageView> {
  const id = randomUUID();
  const filePath = getImagePath(imageDir, id, facts.type);
  await mkdir(imageDir, { recursive: true, mode: 0o700 });
  try {
    return await getPrisma().$transaction(async (tx) => {
      await assertPoolRoom(tx, bytes.length, uploaderSessionId);
      await writeFile(filePath, bytes, { flag: "wx", mode: 0o600 });
      return toImageView(await tx.queueImage.create({ data: { id, name, bytes: bytes.length, uploaderSessionId, ...facts } }));
    });
  } catch (error) {
    await deleteImageFile(filePath);
    throw error;
  }
}

function assertWithinBounds(bytes: Buffer, facts: ImageFacts, uploader: ImageView["uploader"]): void {
  const max = PIXEL_MAX[uploader];
  if (!isWithinPixelMax(facts, max)) {
    throw new QueueRequestError(422, "image_too_large", `an image may be at most ${max.side} pixels a side and ${max.area / 1_000_000} megapixels`);
  }
  if (uploader === "session" && !isWithinAnimationMax(bytes, facts)) {
    const limit = `${ANIMATION_MAX.frames} frames and ${ANIMATION_MAX.framePixels / 1_000_000} million frame-pixels`;
    throw new QueueRequestError(422, "animation_too_large", `an animation may hold at most ${limit}`);
  }
}

async function assertPoolRoom(tx: Prisma.TransactionClient, uploadBytes: number, uploaderSessionId: string | null): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('monitor.queue_images.upload', 0))`;
  if (uploaderSessionId === null) await assertOwnerRoom(tx, uploadBytes);
  else await assertSessionRoom(tx, uploadBytes, uploaderSessionId);
}

/** Owner uploads only (uploader NULL) → session uploads never take room from the owner's pool. */
async function assertOwnerRoom(tx: Prisma.TransactionClient, uploadBytes: number): Promise<void> {
  const usage = await tx.queueImage.aggregate({
    where: { uploaderSessionId: null, usedAt: null, createdAt: { gt: getUnusedCutoff(new Date()) } },
    _count: true,
    _sum: { bytes: true },
  });
  if (isPastPool({ count: usage._count, bytes: usage._sum.bytes ?? 0 }, uploadBytes, UNCLAIMED_IMAGES_MAX.owner)) {
    throw new QueueRequestError(429, "unclaimed_images_full", "too many uploads wait for a send; send or wait for the daily clean-up");
  }
}

async function assertSessionRoom(tx: Prisma.TransactionClient, uploadBytes: number, uploaderSessionId: string): Promise<void> {
  const session = await tx.queueSession.findUnique({ where: { sessionId: uploaderSessionId }, select: { sessionId: true } });
  if (session === null) throw new QueueRequestError(404, "unknown_session", "session not registered");
  const usage = await getSessionPoolUsage(tx, uploaderSessionId);
  if (isPastPool(usage.session, uploadBytes, UNCLAIMED_IMAGES_MAX.perSession)) {
    throw new QueueRequestError(429, "session_unclaimed_full", "this session's uploads waiting for a post fill its pool; post them or wait for the daily clean-up");
  }
  if (isPastPool(usage.allSessions, uploadBytes, UNCLAIMED_IMAGES_MAX.allSessions)) {
    throw new QueueRequestError(429, "all_sessions_unclaimed_full", "the sessions' uploads waiting for a post fill their shared pool; wait for a post or the daily clean-up");
  }
  if (usage.totalBytes + uploadBytes > SESSION_IMAGES_BYTES_MAX) {
    throw new QueueRequestError(409, "session_images_total_full", "session images kept reached their total; no further session upload is taken");
  }
}

/** One read of every session pool: this session's and all sessions' unclaimed uploads inside the window, and every session byte kept. */
async function getSessionPoolUsage(
  tx: Prisma.TransactionClient,
  uploaderSessionId: string,
): Promise<{ session: PoolUsage; allSessions: PoolUsage; totalBytes: number }> {
  // float8 → a JS number; a bigint sum would come back as BigInt
  const rows = await tx.$queryRaw<Array<{ sessionCount: number; sessionBytes: number; allCount: number; allBytes: number; totalBytes: number }>>`
    SELECT
      count(*) FILTER (WHERE "used_at" IS NULL AND "uploader_session_id" = ${uploaderSessionId}::uuid)::int AS "sessionCount",
      coalesce(sum("bytes") FILTER (WHERE "used_at" IS NULL AND "uploader_session_id" = ${uploaderSessionId}::uuid), 0)::float8 AS "sessionBytes",
      count(*) FILTER (WHERE "used_at" IS NULL)::int AS "allCount",
      coalesce(sum("bytes") FILTER (WHERE "used_at" IS NULL), 0)::float8 AS "allBytes",
      coalesce(sum("bytes"), 0)::float8 AS "totalBytes"
    FROM "monitor"."queue_images"
    WHERE "uploader_session_id" IS NOT NULL AND ("used_at" IS NOT NULL OR "created_at" > ${getUnusedCutoff(new Date())})`;
  // an aggregate without GROUP BY always returns one row
  const usage = rows[0] ?? { sessionCount: 0, sessionBytes: 0, allCount: 0, allBytes: 0, totalBytes: 0 };
  return {
    session: { count: usage.sessionCount, bytes: usage.sessionBytes },
    allSessions: { count: usage.allCount, bytes: usage.allBytes },
    totalBytes: usage.totalBytes,
  };
}

function isPastPool(usage: PoolUsage, uploadBytes: number, max: PoolUsage): boolean {
  return usage.count + 1 > max.count || usage.bytes + uploadBytes > max.bytes;
}

/** @throws QueueRequestError 404 when no row or no file holds the id */
export async function getImageFileOrThrow(imageDir: string, id: string): Promise<ImageFile> {
  const row = await getPrisma().queueImage.findUnique({ where: { id } });
  if (row === null) throw new QueueRequestError(404, "unknown_image", "image not found");
  const filePath = getImagePath(imageDir, row.id, row.type);
  try {
    const fileName = path.basename(filePath);
    const downloadName = getDownloadName(row.name, getDownloadExtension(row.name, row.type)) ?? fileName;
    return { bytes: await readFile(filePath), mime: STORED_FORMATS[row.type].mime, fileName, downloadName, isDrawn: row.type in IMAGE_FORMATS };
  } catch (error) {
    if (errnoCode(error) === "ENOENT") throw new QueueRequestError(404, "unknown_image", "image file not found");
    throw error;
  }
}

// A text file keeps its own allowed extension (notes.md stays notes.md); any other type takes its stored one
function getDownloadExtension(label: string, type: QueueImageType): string {
  const own = getLabelExtension(label);
  return type === "text" && own !== null && isTextExtension(own) ? own : STORED_FORMATS[type].extension;
}

/**
 * The label as a saved file name: refused characters and leading dots removed (never a hidden file), the extension forced to the
 * sniffed type → a label `x.html` saves as `x.html.png`, never as a document the browser would open.
 * @returns null when nothing of the label is left
 */
function getDownloadName(label: string, extension: string): string | null {
  const name = label.replace(DOWNLOAD_NAME_REFUSED, "").replace(/^\.+/, "");
  if (name === "") return null;
  return name.toLowerCase().endsWith(`.${extension}`) ? name : `${name}.${extension}`;
}

/**
 * Claims every image for one send, reply or answer, then links each to every item in order — inside the caller's transaction,
 * so a send, reply or answer that fails claims nothing. One guarded write → two sends racing for an image cannot both take it.
 * Only uploads of the claimer's own uploader → an owner act never takes a session's upload, a session never another's or the owner's.
 * @param uploaderSessionId - null for an owner act; the posting session's id for its own post
 * @throws QueueRequestError 409 when an image is unknown, another uploader's, already used, or past the window — one answer for all
 */
export async function putItemImages(tx: Prisma.TransactionClient, itemIds: bigint[], imageIds: string[], uploaderSessionId: string | null): Promise<void> {
  if (imageIds.length === 0) return;
  const claimed = await tx.$executeRaw`
    UPDATE "monitor"."queue_images" SET "used_at" = now()
    WHERE "id" = ANY(${imageIds}::uuid[]) AND "used_at" IS NULL AND "created_at" > ${getUnusedCutoff(new Date())}
      AND "uploader_session_id" IS NOT DISTINCT FROM ${uploaderSessionId}::uuid`;
  if (claimed !== imageIds.length) {
    throw new QueueRequestError(409, "image_unavailable", "every image must be an upload from the last day that no other order used");
  }
  // an answer's images follow the ones its session posted the item with
  const linked = await tx.queueItemImage.groupBy({ by: ["itemId"], where: { itemId: { in: itemIds } }, _max: { position: true } });
  const nextPosition = new Map(linked.map((row) => [row.itemId, (row._max.position ?? -1) + 1]));
  await tx.queueItemImage.createMany({
    data: itemIds.flatMap((itemId) => imageIds.map((imageId, index) => ({ itemId, position: (nextPosition.get(itemId) ?? 0) + index, imageId }))),
  });
}

/**
 * Links the owner's images of an item to the one its answer is sent on as, in the same order. They are used uploads, which
 * putItemImages refuses, so the stored links alone name them; the former session's uploads stay behind.
 */
export async function putSentOnImages(tx: Prisma.TransactionClient, itemId: { from: bigint; to: bigint }): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO "monitor"."queue_item_images" ("item_id", "position", "image_id")
    SELECT ${itemId.to}::bigint, l."position", l."image_id"
    FROM "monitor"."queue_item_images" l JOIN "monitor"."queue_images" i ON i."id" = l."image_id"
    WHERE l."item_id" = ${itemId.from}::bigint AND i."uploader_session_id" IS NULL`;
}

export function getUnusedCutoff(now: Date): Date {
  return new Date(now.getTime() - UNUSED_IMAGE_TTL_MS);
}

/** The image id a stored file name carries, or null for any other name. */
export function getStoredImageId(fileName: string): string | null {
  return STORED_NAME_SHAPE.exec(fileName)?.[1] ?? null;
}

/** Every built path is checked against the folder → no stored row can name a file outside it. */
export function getImagePath(imageDir: string, id: string, type: QueueImageType): string {
  const filePath = path.join(imageDir, `${id}.${STORED_FORMATS[type].extension}`);
  assertPathInsideRoot(filePath, imageDir);
  return filePath;
}

export async function deleteImageFile(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch (error) {
    if (errnoCode(error) !== "ENOENT") throw error;
  }
}

export function getImageViews(links: ImageLink[]): ImageView[] {
  return links.map((link) => toImageView(link.image));
}

/** The owner's images only → a session reads no path of any session's upload, its own included. */
export function getSessionImageViews(imageDir: string, links: ImageLink[]): SessionImageView[] {
  return links
    .filter((link) => link.image.uploaderSessionId === null)
    .map((link) => ({ ...toImageView(link.image), path: getImagePath(imageDir, link.image.id, link.image.type) }));
}

export function getSessionUploadViews(links: ImageLink[], sessionId: string): SessionUploadView[] {
  return links.filter((link) => link.image.uploaderSessionId === sessionId).map((link) => ({ id: link.image.id, name: link.image.name }));
}

function toImageView(row: QueueImage): ImageView {
  return { id: row.id, name: row.name, type: row.type, bytes: row.bytes, width: row.width, height: row.height, uploader: row.uploaderSessionId === null ? "owner" : "session" };
}
