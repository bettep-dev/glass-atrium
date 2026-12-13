// Images on orders, report replies and decision answers: upload (type by content, byte size, pixel bounds, page origin), the owner's and the
// sessions' pools, serve (image-only headers), the link from a send, reply or answer to its images (count, reuse, age, uploader), the views
// that return them, the session-side paths.
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/queue.images.route.test.ts

import test, { after, before, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import "dotenv/config";

import Fastify, { type FastifyInstance, type LightMyRequestResponse } from "fastify";

import type { Prisma } from "../src/generated/prisma/client.js";
import { disconnectPrisma, getPrisma } from "../src/server/db.js";
import { registerAuditLogHook } from "../src/server/middleware/audit-log.js";
import { IMAGE_BYTES_MAX, SESSION_IMAGES_BYTES_MAX, UNCLAIMED_IMAGES_MAX, createImage, getUnusedCutoff } from "../src/server/queue/images.js";
import { MAX_ATTACHMENTS } from "../src/server/queue/schemas.js";
import { registerRequestGuards } from "../src/server/request-guards.js";
import { registerQueueRoutes } from "../src/server/routes/queue.js";
import { deleteDirectory } from "./lib/remove-dir.js";
import { lockQueueRows, unlockQueueRows } from "./lib/queue-rows-lock.js";
import { REPO_SECRET_SCANNER_PATH } from "./lib/scanner-path.js";

const PORT = 16145;
const HOST = `127.0.0.1:${PORT}`;
const SAME_ORIGIN = { "sec-fetch-site": "same-origin" } as const;
const DAY_MS = 24 * 60 * 60 * 1000;
const QUEUE_OPS_SOURCE = fileURLToPath(new URL("../../scripts/lib/queue-ops.sh", import.meta.url));
const QUEUE_MCP_SOURCE = fileURLToPath(new URL("../../scripts/atrium-queue-mcp.sh", import.meta.url));

// Real 3 × 2 files (PNG built by zlib, JPEG and GIF converted from it by sips); WebP is a real 1 × 1 lossless file
const IMAGE = {
  png: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR4nGP4z8AAQQxwFgBB0gX7h/C5SAAAAABJRU5ErkJggg==", "base64"),
  gif: Buffer.from("R0lGODdhAwACAJEAAAAAAP8AAP///wAAACH5BAQAAAAALAAAAAADAAIAAAICjF8AOw==", "base64"),
  webp: Buffer.from("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==", "base64"),
  jpeg: Buffer.from(
    "/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAA6ADAAQAAAABAAAAAgAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAAgADAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwUDAwMFBgUFBQUGCAYGBgYGCAoICAgICAgKCgoKCgoKCgwMDAwMDA4ODg4ODw8PDw8PDw8PD//bAEMBAgICBAQEBwQEBxALCQsQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEP/dAAQAAf/aAAwDAQACEQMRAD8A+L6KKK/lM/38P//Z",
    "base64",
  ),
} as const;

const fixtureRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "queue-images-")));
const imageDir = path.join(fixtureRoot, "images");
const trackedSessionIds: string[] = [];
const trackedImageIds: string[] = [];
let app: FastifyInstance;

before(async () => {
  await lockQueueRows();
  app = Fastify({ logger: false });
  // the app's own guard order (app.ts → buildApp): text/plain gone before any route → the upload sees production parsers
  registerRequestGuards(app);
  await registerQueueRoutes(app, { port: PORT, homeDir: path.join(fixtureRoot, "home"), cliPath: "/opt/atrium-test/scripts/atrium-queue.sh", imageDir, scannerPath: REPO_SECRET_SCANNER_PATH });
  await app.ready();
});

after(async () => {
  await app.close();
  const prisma = getPrisma();
  await prisma.queueItem.deleteMany({ where: { sessionId: { in: trackedSessionIds } } });
  await prisma.queueImage.deleteMany({ where: { id: { in: trackedImageIds } } });
  await prisma.queueSession.deleteMany({ where: { sessionId: { in: trackedSessionIds } } });
  await unlockQueueRows();
  await disconnectPrisma();
  deleteDirectory(fixtureRoot);
});

function send(method: "GET" | "POST", url: string, body?: object, headers: Record<string, string> = SAME_ORIGIN): Promise<LightMyRequestResponse> {
  return app.inject({ method, url, headers: { host: HOST, ...headers }, ...(body === undefined ? {} : { payload: body }) });
}

async function upload(bytes: Buffer, name: string, contentType: string, headers: Record<string, string> = SAME_ORIGIN): Promise<LightMyRequestResponse> {
  const response = await app.inject({
    method: "POST",
    url: `/api/queue/owner/images?name=${encodeURIComponent(name)}`,
    headers: { host: HOST, "content-type": contentType, ...headers },
    payload: bytes,
  });
  if (response.statusCode === 201) trackedImageIds.push(response.json().id);
  return response;
}

async function uploadPngId(name = "shot-1.png"): Promise<string> {
  const response = await upload(IMAGE.png, name, "image/png");
  assert.equal(response.statusCode, 201, response.body);
  return response.json().id;
}

async function seedSession(): Promise<string> {
  const sessionId = randomUUID();
  trackedSessionIds.push(sessionId);
  await getPrisma().queueSession.create({
    data: {
      sessionId,
      isConfigDirSet: false,
      profileLabel: "default",
      cwd: "/Users/owner/Desktop/git/glass-atrium/monitor",
      processStartTime: "Mon Nov  9 08:01:12 2026",
      state: "live",
      lastSeenAt: new Date(),
      pid: 700_000 + Math.floor(Math.random() * 100_000),
    },
  });
  return sessionId;
}

async function seedReport(sessionId: string, overrides: Partial<Prisma.QueueItemUncheckedCreateInput> = {}): Promise<bigint> {
  const item = await getPrisma().queueItem.create({
    data: { kind: "report", sessionId, title: "Build finished", body: "All 12 suites green.", ...overrides },
  });
  return item.id;
}

const OPTIONS = [
  { code: "R1", label: "Keep the index", pros: "fast reads", cons: "slower writes" },
  { code: "R2", label: "Drop the index", pros: "fast writes", cons: "slow reads" },
];

function seedDecision(sessionId: string, overrides: Partial<Prisma.QueueItemUncheckedCreateInput> = {}): Promise<bigint> {
  return seedReport(sessionId, { kind: "decision", title: "Keep the index?", options: OPTIONS, recommendedCode: "R1", ...overrides });
}

// A session's raw-body upload, sent as its CLI sends it: no browser header
async function uploadAsSession(sessionId: string, bytes: Buffer, name: string, contentType = "application/octet-stream", query = ""): Promise<LightMyRequestResponse> {
  const response = await app.inject({
    method: "POST",
    url: `/api/queue/attachments?sessionId=${sessionId}&name=${encodeURIComponent(name)}${query}`,
    headers: { host: HOST, "content-type": contentType },
    payload: bytes,
  });
  if (response.statusCode === 201) trackedImageIds.push(response.json().id);
  return response;
}

async function createSessionImageId(uploaderSessionId: string, name = "session-shot.png"): Promise<string> {
  const response = await uploadAsSession(uploaderSessionId, IMAGE.png, name);
  assert.equal(response.statusCode, 201, response.body);
  return response.json().id;
}

function postAsSession(body: object): Promise<LightMyRequestResponse> {
  return send("POST", "/api/queue/items", body, {});
}

// Rows as an upload leaves them; `bytes` carries the stored size without writing the file.
async function seedUploads(count: number, bytes: number, fields: Partial<Prisma.QueueImageUncheckedCreateInput> = {}): Promise<void> {
  const ids = Array.from({ length: count }, () => randomUUID());
  trackedImageIds.push(...ids);
  await getPrisma().queueImage.createMany({ data: ids.map((id) => ({ id, name: "seed.png", type: "png", bytes, width: 3, height: 2, ...fields })) });
}

async function deleteUnclaimed(): Promise<void> {
  await getPrisma().queueImage.deleteMany({ where: { id: { in: trackedImageIds }, usedAt: null } });
}

function getStoredNames(): string[] {
  try {
    return readdirSync(imageDir);
  } catch {
    return [];
  }
}

describe("image upload", () => {
  const rows = [
    { name: "a PNG", bytes: IMAGE.png, declared: "image/png", type: "png", file: "png", width: 3, height: 2 },
    { name: "a JPEG", bytes: IMAGE.jpeg, declared: "image/jpeg", type: "jpeg", file: "jpg", width: 3, height: 2 },
    { name: "a WebP", bytes: IMAGE.webp, declared: "image/webp", type: "webp", file: "webp", width: 1, height: 1 },
    { name: "a GIF", bytes: IMAGE.gif, declared: "image/gif", type: "gif", file: "gif", width: 3, height: 2 },
    { name: "a PNG declared as JPEG", bytes: IMAGE.png, declared: "image/jpeg", type: "png", file: "png", width: 3, height: 2 },
    { name: "a PNG declared as octet-stream", bytes: IMAGE.png, declared: "application/octet-stream", type: "png", file: "png", width: 3, height: 2 },
  ];
  for (const row of rows) {
    test(`${row.name} is stored under a server-made name with the type and pixel size its bytes carry`, async () => {
      const response = await upload(row.bytes, "../../etc/passwd shot.png", row.declared);
      assert.equal(response.statusCode, 201, response.body);
      const view = response.json();
      assert.deepEqual(
        { type: view.type, bytes: view.bytes, width: view.width, height: view.height, name: view.name },
        { type: row.type, bytes: row.bytes.length, width: row.width, height: row.height, name: "../../etc/passwd shot.png" },
      );
      const stored = path.join(imageDir, `${view.id}.${row.file}`);
      assert.deepEqual(readFileSync(stored), row.bytes);
      assert.equal(statSync(stored).mode & 0o777, 0o600);
      assert.equal(statSync(imageDir).mode & 0o777, 0o700);
    });
  }

  test("content that is not one of the four image types is refused and nothing is stored", async () => {
    const refused = [
      { name: "a PDF named and declared as PNG", bytes: Buffer.from("%PDF-1.7\n1 0 obj << >> endobj\n"), declared: "image/png" },
      { name: "an SVG declared as PNG", bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), declared: "image/png" },
      { name: "a PNG cut inside its header", bytes: IMAGE.png.subarray(0, 20), declared: "image/png" },
      { name: "an empty body", bytes: Buffer.alloc(0), declared: "image/png" },
    ];
    for (const row of refused) {
      const before = getStoredNames().length;
      const response = await upload(row.bytes, "plan.png", row.declared);
      assert.equal(response.statusCode, 415, `${row.name}: ${response.body}`);
      assert.equal(response.json().error, "unsupported_image", row.name);
      assert.equal(getStoredNames().length, before, row.name);
    }
  });

  test("a declared type outside the image types never reaches the upload", async () => {
    for (const declared of ["text/plain", "multipart/form-data; boundary=x", "image/svg+xml"]) {
      const response = await upload(IMAGE.png, "shot.png", declared);
      assert.equal(response.statusCode, 415, `${declared}: ${response.body}`);
    }
  });

  test("a body over the size limit is refused and nothing is stored", async () => {
    const before = getStoredNames().length;
    const oversized = Buffer.concat([IMAGE.png, Buffer.alloc(IMAGE_BYTES_MAX - IMAGE.png.length + 1)]);
    const response = await upload(oversized, "huge.png", "image/png");
    assert.equal(response.statusCode, 413, response.body);
    assert.equal(getStoredNames().length, before);
  });

  test("an upload without the monitor page's origin is refused", async () => {
    const response = await upload(IMAGE.png, "shot.png", "image/png", {});
    assert.equal(response.statusCode, 403, response.body);
  });

  test("a missing or multi-line name is refused", async () => {
    for (const url of ["/api/queue/owner/images", `/api/queue/owner/images?name=${encodeURIComponent("a\nb.png")}`]) {
      const response = await app.inject({ method: "POST", url, headers: { host: HOST, "content-type": "image/png", ...SAME_ORIGIN }, payload: IMAGE.png });
      assert.equal(response.statusCode, 400, `${url}: ${response.body}`);
    }
  });
});

// Small bodies declaring a large canvas: the store reads the header alone, so no large file is needed
describe("pixel bounds", () => {
  function buildPng(width: number, height: number): Buffer {
    const bytes = Buffer.from(IMAGE.png);
    bytes.writeUInt32BE(width, 16);
    bytes.writeUInt32BE(height, 20);
    return bytes;
  }

  // acTL claiming `frames`, then `fcTls` frame controls each covering the whole canvas, between IHDR and IDAT
  function buildApng(width: number, height: number, frames: number, fcTls = frames): Buffer {
    const controls = Array.from({ length: fcTls }, () => buildFrameControl({ width, height }));
    return insertPngChunks(buildPng(width, height), [buildAnimationControl(frames), ...controls]);
  }

  // chunk CRCs left zero (the walk reads none); after IHDR, or after IDAT just before IEND
  function insertPngChunks(png: Buffer, chunks: Buffer[], isAfterImageData = false): Buffer {
    const at = isAfterImageData ? png.length - 12 : 33;
    return Buffer.concat([png.subarray(0, at), ...chunks, png.subarray(at)]);
  }

  function buildAnimationControl(frames: number): Buffer {
    const control = Buffer.alloc(8);
    control.writeUInt32BE(frames, 0);
    return buildPngChunk("acTL", control);
  }

  // fcTL: sequence, width, height, x and y offset (uint32 each), delays, dispose and blend → 26 bytes, `size` cuts it
  function buildFrameControl(frame: { width: number; height: number; x?: number; y?: number }, size = 26): Buffer {
    const control = Buffer.alloc(26);
    control.writeUInt32BE(frame.width, 4);
    control.writeUInt32BE(frame.height, 8);
    control.writeUInt32BE(frame.x ?? 0, 12);
    control.writeUInt32BE(frame.y ?? 0, 16);
    return buildPngChunk("fcTL", control.subarray(0, size));
  }

  function buildPngChunk(type: string, data: Buffer): Buffer {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, "latin1");
    return Buffer.concat([head, data, Buffer.alloc(4)]);
  }

  function buildJpeg(width: number, height: number): Buffer {
    const bytes = Buffer.from(IMAGE.jpeg);
    const frame = bytes.indexOf(Buffer.from([0xff, 0xc0]));
    bytes.writeUInt16BE(height, frame + 5);
    bytes.writeUInt16BE(width, frame + 7);
    return bytes;
  }

  // GIF89a, 2-colour table, NETSCAPE2.0 loop, 1 × 1 frames, the last one with a local colour table
  function buildAnimatedGif(width: number, height: number, frames = 2): Buffer {
    const screen = Buffer.alloc(13);
    screen.write("GIF89a", 0, "latin1");
    screen.writeUInt16LE(width, 6);
    screen.writeUInt16LE(height, 8);
    screen.writeUInt8(0x80, 10);
    const loop = Buffer.concat([Buffer.from([0x21, 0xff, 0x0b]), Buffer.from("NETSCAPE2.0", "latin1"), Buffer.from([0x03, 0x01, 0x00, 0x00, 0x00])]);
    const frame = Buffer.from([0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00, 0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0x02, 0x02, 0x44, 0x01, 0x00]);
    const localTableFrame = Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0x80, 0, 0, 0, 0xff, 0xff, 0xff, 0x02, 0x02, 0x44, 0x01, 0x00]);
    const body = [...Array.from({ length: frames - 1 }, () => frame), localTableFrame];
    return Buffer.concat([screen, Buffer.from([0, 0, 0, 0xff, 0xff, 0xff]), loop, ...body, Buffer.from([0x3b])]);
  }

  // VP8X with the animation flag, ANIM, ANMF frames each holding the 1 × 1 lossless bitstream
  function buildAnimatedWebp(width: number, height: number, frames = 2): Buffer {
    const canvas = Buffer.alloc(18);
    canvas.write("VP8X", 0, "latin1");
    canvas.writeUInt32LE(10, 4);
    canvas.writeUInt8(0x02, 8);
    canvas.writeUIntLE(width - 1, 12, 3);
    canvas.writeUIntLE(height - 1, 15, 3);
    const anim = Buffer.alloc(14);
    anim.write("ANIM", 0, "latin1");
    anim.writeUInt32LE(6, 4);
    const bitstream = IMAGE.webp.subarray(12);
    const frame = Buffer.alloc(24);
    frame.write("ANMF", 0, "latin1");
    frame.writeUInt32LE(16 + bitstream.length, 4);
    frame.writeUIntLE(100, 20, 3);
    const body = Buffer.concat([Buffer.from("WEBP", "latin1"), canvas, anim, ...Array.from({ length: frames }, () => [frame, bitstream]).flat()]);
    const riff = Buffer.alloc(8);
    riff.write("RIFF", 0, "latin1");
    riff.writeUInt32LE(body.length, 4);
    return Buffer.concat([riff, body]);
  }

  test("an upload whose header declares a side past 16,384 or an area past 50 megapixels is refused and nothing is stored", async () => {
    const refused = [
      { name: "a PNG one pixel wider than a side may be", bytes: buildPng(16_385, 1), declared: "image/png" },
      { name: "a PNG one pixel taller than a side may be", bytes: buildPng(1, 16_385), declared: "image/png" },
      { name: "a JPEG one pixel wider than a side may be", bytes: buildJpeg(16_385, 2), declared: "image/jpeg" },
      { name: "a PNG with both sides inside whose area passes", bytes: buildPng(10_000, 5_001), declared: "image/png" },
      { name: "a PNG wider than the int4 pixel column", bytes: buildPng(0x80000000, 1), declared: "image/png" },
      { name: "an animated GIF whose canvas passes a side", bytes: buildAnimatedGif(16_385, 1), declared: "image/gif" },
      { name: "an animated WebP whose canvas passes the area", bytes: buildAnimatedWebp(16_384, 16_384), declared: "image/webp" },
    ];
    for (const row of refused) {
      const before = getStoredNames().length;
      const response = await upload(row.bytes, "plan.png", row.declared);
      assert.equal(response.statusCode, 422, `${row.name}: ${response.body}`);
      assert.equal(response.json().error, "image_too_large", row.name);
      assert.equal(getStoredNames().length, before, row.name);
    }
  });

  test("an upload at the side or the area bound is stored with its header's canvas, an animation's included", async () => {
    const taken = [
      { name: "a PNG at the side bound", bytes: buildPng(16_384, 3_051), declared: "image/png", type: "png", width: 16_384, height: 3_051 },
      { name: "a PNG at the area bound", bytes: buildPng(10_000, 5_000), declared: "image/png", type: "png", width: 10_000, height: 5_000 },
      { name: "an animated GIF at the area bound", bytes: buildAnimatedGif(10_000, 5_000), declared: "image/gif", type: "gif", width: 10_000, height: 5_000 },
      { name: "an animated WebP at the side bound", bytes: buildAnimatedWebp(16_384, 3_051), declared: "image/webp", type: "webp", width: 16_384, height: 3_051 },
    ];
    for (const row of taken) {
      const response = await upload(row.bytes, "plan.png", row.declared);
      assert.equal(response.statusCode, 201, `${row.name}: ${response.body}`);
      const view = response.json();
      assert.deepEqual({ type: view.type, width: view.width, height: view.height }, { type: row.type, width: row.width, height: row.height }, row.name);
    }
  });

  test("a session upload past 8,192 a side, 25 megapixels, 100 frames or 100 million frame-pixels is refused with its code and nothing is stored", async () => {
    await deleteUnclaimed();
    const uploader = await seedSession();
    const refused = [
      { name: "a PNG one pixel wider than a session side may be", bytes: buildPng(8_193, 1), error: "image_too_large" },
      { name: "a JPEG one pixel taller than a session side may be", bytes: buildJpeg(2, 8_193), error: "image_too_large" },
      { name: "a PNG with both sides inside whose area passes 25 megapixels", bytes: buildPng(5_000, 5_001), error: "image_too_large" },
      { name: "a GIF of 101 frames", bytes: buildAnimatedGif(1, 1, 101), error: "animation_too_large" },
      { name: "a GIF whose 5 frames on a 25-megapixel canvas pass 100 million frame-pixels", bytes: buildAnimatedGif(5_000, 5_000, 5), error: "animation_too_large" },
      { name: "a WebP of 101 frames", bytes: buildAnimatedWebp(1, 1, 101), error: "animation_too_large" },
      { name: "a WebP whose 5 frames on a 25-megapixel canvas pass 100 million frame-pixels", bytes: buildAnimatedWebp(5_000, 5_000, 5), error: "animation_too_large" },
      { name: "an APNG of 101 frames", bytes: buildApng(1, 1, 101), error: "animation_too_large" },
      { name: "an APNG whose 5 frames on a 25-megapixel canvas pass 100 million frame-pixels", bytes: buildApng(5_000, 5_000, 5), error: "animation_too_large" },
      { name: "an APNG whose acTL claims 1 frame over 101 frame controls", bytes: buildApng(1, 1, 1, 101), error: "animation_too_large" },
      { name: "an APNG cut inside its acTL", bytes: buildApng(1, 1, 2).subarray(0, 33 + 8 + 4), error: "animation_too_large" },
      { name: "an APNG whose acTL claims 101 frames over 2 frame controls", bytes: buildApng(1, 1, 101, 2), error: "animation_too_large" },
      {
        name: "an APNG whose acTL follows the first IDAT, with 101 frame controls",
        bytes: insertPngChunks(buildPng(1, 1), [buildAnimationControl(1), ...Array.from({ length: 101 }, () => buildFrameControl({ width: 1, height: 1 }))], true),
        error: "animation_too_large",
      },
      {
        name: "an APNG frame control whose frame runs past the canvas's right edge",
        bytes: insertPngChunks(buildPng(2, 2), [buildAnimationControl(1), buildFrameControl({ width: 2, height: 2, x: 1 })]),
        error: "animation_too_large",
      },
      {
        name: "an APNG frame control whose frame runs past the canvas's bottom edge",
        bytes: insertPngChunks(buildPng(2, 2), [buildAnimationControl(1), buildFrameControl({ width: 2, height: 2, y: 1 })]),
        error: "animation_too_large",
      },
      { name: "an APNG frame control of zero width", bytes: insertPngChunks(buildPng(2, 2), [buildAnimationControl(1), buildFrameControl({ width: 0, height: 2 })]), error: "animation_too_large" },
      { name: "an APNG frame control of zero height", bytes: insertPngChunks(buildPng(2, 2), [buildAnimationControl(1), buildFrameControl({ width: 2, height: 0 })]), error: "animation_too_large" },
      { name: "an APNG frame control cut to 20 bytes", bytes: insertPngChunks(buildPng(1, 1), [buildAnimationControl(1), buildFrameControl({ width: 1, height: 1 }, 20)]), error: "animation_too_large" },
    ];
    for (const row of refused) {
      const before = { names: getStoredNames().length, rows: await getPrisma().queueImage.count() };
      const response = await uploadAsSession(uploader, row.bytes, "plan.png");
      assert.deepEqual([response.statusCode, response.json().error], [422, row.error], `${row.name}: ${response.body}`);
      assert.deepEqual({ names: getStoredNames().length, rows: await getPrisma().queueImage.count() }, before, row.name);
    }
  });

  test("a session upload at the side, area, frame or frame-pixel bound is stored; the owner's own bounds stay wider", async () => {
    await deleteUnclaimed();
    const uploader = await seedSession();
    const taken = [
      { name: "a PNG at the session side bound", bytes: buildPng(8_192, 3_051) },
      { name: "a PNG at the session area bound", bytes: buildPng(5_000, 5_000) },
      { name: "a GIF of 100 frames on a 1-megapixel canvas", bytes: buildAnimatedGif(1_000, 1_000, 100) },
      { name: "a WebP of 4 frames on a 25-megapixel canvas", bytes: buildAnimatedWebp(5_000, 5_000, 4) },
      { name: "an APNG of 100 frames on a 1-megapixel canvas", bytes: buildApng(1_000, 1_000, 100) },
      { name: "an APNG of 4 frames on a 25-megapixel canvas", bytes: buildApng(5_000, 5_000, 4) },
    ];
    for (const row of taken) {
      const response = await uploadAsSession(uploader, row.bytes, "plan.png");
      assert.equal(response.statusCode, 201, `${row.name}: ${response.body}`);
    }
    const owner = await upload(buildAnimatedGif(10_000, 5_000, 101), "owner-long.gif", "image/gif");
    assert.equal(owner.statusCode, 201, owner.body);
    await deleteUnclaimed();
  });
});

describe("session upload route", () => {
  beforeEach(deleteUnclaimed);

  test("each image type is stored as the naming session's upload, its type from the bytes alone and its name a label", async () => {
    const uploader = await seedSession();
    const rows = [
      { name: "a PNG declared as JPEG", bytes: IMAGE.png, declared: "image/jpeg", type: "png", file: "png" },
      { name: "a JPEG declared as octet-stream", bytes: IMAGE.jpeg, declared: "application/octet-stream", type: "jpeg", file: "jpg" },
      { name: "a WebP", bytes: IMAGE.webp, declared: "image/webp", type: "webp", file: "webp" },
      { name: "a GIF declared as PNG", bytes: IMAGE.gif, declared: "image/png", type: "gif", file: "gif" },
    ];
    for (const row of rows) {
      const response = await uploadAsSession(uploader, row.bytes, "../../etc/passwd shot.png", row.declared);
      assert.equal(response.statusCode, 201, `${row.name}: ${response.body}`);
      const view = response.json();
      const stored = await getPrisma().queueImage.findUniqueOrThrow({ where: { id: view.id } });
      assert.deepEqual([view.type, view.name, stored.uploaderSessionId], [row.type, "../../etc/passwd shot.png", uploader], row.name);
      assert.deepEqual(readFileSync(path.join(imageDir, `${view.id}.${row.file}`)), row.bytes, row.name);
    }
    await deleteUnclaimed();
  });

  test("bytes that are no image, a renamed SVG or HTML page included, are refused 415 and nothing is stored", async () => {
    const uploader = await seedSession();
    const refused = [
      { name: "a PDF declared as PNG", bytes: Buffer.from("%PDF-1.7\n1 0 obj << >> endobj\n"), declared: "image/png" },
      { name: "an SVG named and declared as PNG", bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), declared: "image/png" },
      { name: "an HTML page declared as octet-stream", bytes: Buffer.from("<!doctype html><script>alert(1)</script>"), declared: "application/octet-stream" },
      { name: "plain text declared as octet-stream", bytes: Buffer.from("The harbor lights came on one by one as the evening tide rolled in.\n"), declared: "application/octet-stream" },
    ];
    for (const row of refused) {
      const before = { names: getStoredNames().length, rows: await getPrisma().queueImage.count() };
      const response = await uploadAsSession(uploader, row.bytes, "shot.png", row.declared);
      assert.deepEqual([response.statusCode, response.json().error], [415, "unsupported_image"], `${row.name}: ${response.body}`);
      assert.deepEqual({ names: getStoredNames().length, rows: await getPrisma().queueImage.count() }, before, row.name);
    }
  });

  test("an upload naming no registered session, a path, a multi-line name or a browser signal is refused and nothing is stored", async () => {
    const uploader = await seedSession();
    const rows = [
      { name: "an unregistered session", act: () => uploadAsSession(randomUUID(), IMAGE.png, "shot.png"), status: 404, error: "unknown_session" },
      { name: "a path beside the bytes", act: () => uploadAsSession(uploader, IMAGE.png, "shot.png", "image/png", "&path=%2Fetc%2Fhosts"), status: 400, error: "invalid_input" },
      { name: "a multi-line name", act: () => uploadAsSession(uploader, IMAGE.png, "a\nb.png"), status: 400, error: "invalid_input" },
      {
        name: "a browser signal",
        act: () =>
          app.inject({ method: "POST", url: `/api/queue/attachments?sessionId=${uploader}&name=shot.png`, headers: { host: HOST, "content-type": "image/png", ...SAME_ORIGIN }, payload: IMAGE.png }),
        status: 403,
        error: "browser_request_refused",
      },
    ];
    for (const row of rows) {
      const before = { names: getStoredNames().length, rows: await getPrisma().queueImage.count() };
      const response = await row.act();
      assert.deepEqual([response.statusCode, response.json().error], [row.status, row.error], `${row.name}: ${response.body}`);
      assert.deepEqual({ names: getStoredNames().length, rows: await getPrisma().queueImage.count() }, before, row.name);
    }
  });

  test("a body over the size limit is refused and nothing is stored", async () => {
    const before = getStoredNames().length;
    const oversized = Buffer.concat([IMAGE.png, Buffer.alloc(IMAGE_BYTES_MAX - IMAGE.png.length + 1)]);
    const response = await uploadAsSession(await seedSession(), oversized, "huge.png");
    assert.equal(response.statusCode, 413, response.body);
    assert.equal(getStoredNames().length, before);
  });
});

// Its own app → the only audit hook in this file, so every attachment row these tests read is their own
describe("session upload audit", () => {
  const ROUTE = "/api/queue/attachments";
  const suiteStart = new Date();
  let auditedApp: FastifyInstance;

  before(async () => {
    auditedApp = Fastify({ logger: false });
    registerRequestGuards(auditedApp);
    await registerQueueRoutes(auditedApp, { port: PORT, homeDir: path.join(fixtureRoot, "home"), cliPath: "/opt/atrium-test/scripts/atrium-queue.sh", imageDir, scannerPath: REPO_SECRET_SCANNER_PATH });
    registerAuditLogHook(auditedApp);
    await auditedApp.ready();
  });

  after(async () => {
    await auditedApp.close();
    await getPrisma().auditLog.deleteMany({ where: { actionKind: "queue-image.attachments", eventTs: { gte: suiteStart } } });
  });

  async function uploadAudited(sessionId: string, bytes: Buffer): Promise<LightMyRequestResponse> {
    const response = await auditedApp.inject({ method: "POST", url: `${ROUTE}?sessionId=${sessionId}&name=shot.png`, headers: { host: HOST, "content-type": "application/octet-stream" }, payload: bytes });
    if (response.statusCode === 201) trackedImageIds.push(response.json().id);
    return response;
  }

  /** The rows of this route's responses with `statusCode`, once one has landed → the hook writes after the reply, unawaited. */
  async function findAuditRows(statusCode: number): Promise<{ actor: string; actionKind: string; targetTable: string | null; resultCode: string; payload: unknown }[]> {
    const where = { payload: { path: ["status_code"], equals: statusCode }, AND: { payload: { path: ["route"], equals: ROUTE } }, eventTs: { gte: suiteStart } };
    for (let attempt = 0; attempt < 40 && (await getPrisma().auditLog.count({ where })) === 0; attempt += 1) await delay(25);
    return getPrisma().auditLog.findMany({ where, select: { actor: true, actionKind: true, targetTable: true, resultCode: true, payload: true } });
  }

  test("a session's upload writes one row naming the session and the image it stored", async () => {
    const sessionId = await seedSession();
    const response = await uploadAudited(sessionId, IMAGE.png);
    assert.equal(response.statusCode, 201, response.body);
    assert.deepEqual(await findAuditRows(201), [
      {
        actor: `session:${sessionId}`,
        actionKind: "queue-image.attachments",
        targetTable: "queue-image",
        resultCode: "success",
        payload: { method: "POST", route: ROUTE, status_code: 201, change: { sessionId, imageId: response.json().id } },
      },
    ]);
  });

  test("a refused upload writes one blocked row by the uploading session naming no image", async () => {
    const sessionId = await seedSession();
    const response = await uploadAudited(sessionId, Buffer.from("The meadow path ran past the quartz quarry to the harbor.\n"));
    assert.equal(response.statusCode, 415, response.body);
    assert.deepEqual(await findAuditRows(415), [
      { actor: `session:${sessionId}`, actionKind: "queue-image.attachments", targetTable: "queue-image", resultCode: "blocked", payload: { method: "POST", route: ROUTE, status_code: 415 } },
    ]);
  });

  test("an upload naming no session writes one blocked row by the unknown session, never the page", async () => {
    const response = await auditedApp.inject({ method: "POST", url: `${ROUTE}?name=shot.png`, headers: { host: HOST, "content-type": "application/octet-stream" }, payload: IMAGE.png });
    assert.equal(response.statusCode, 400, response.body);
    assert.deepEqual(await findAuditRows(400), [
      { actor: "session:-", actionKind: "queue-image.attachments", targetTable: "queue-image", resultCode: "blocked", payload: { method: "POST", route: ROUTE, status_code: 400 } },
    ]);
  });
});

describe("images on a session post", () => {
  beforeEach(deleteUnclaimed);

  const getLinkedIds = async (itemId: number) =>
    (await getPrisma().queueItemImage.findMany({ where: { itemId: BigInt(itemId) }, orderBy: { position: "asc" } })).map((link) => link.imageId);

  test("a report or a decision links the session's own uploads in the order named and marks them used", async () => {
    const sessionId = await seedSession();
    const posts = [
      { kind: "report", title: "Build finished", body: "See the two shots." },
      { kind: "decision", title: "Keep the index?", body: "See the two shots.", options: OPTIONS, recommendedCode: "R1" },
    ];
    for (const post of posts) {
      const ids = [await createSessionImageId(sessionId, "second.png"), await createSessionImageId(sessionId, "first.png")];
      const response = await postAsSession({ ...post, sessionId, attachmentIds: ids });
      assert.equal(response.statusCode, 201, `${post.kind}: ${response.body}`);
      assert.deepEqual(await getLinkedIds(response.json().id), ids, post.kind);
      const used = await getPrisma().queueImage.findMany({ where: { id: { in: ids } }, select: { usedAt: true } });
      assert.ok(used.every((image) => image.usedAt !== null), post.kind);
    }
  });

  test("a post naming an owner upload, another session's, a used, a past-window or a missing id is refused as one, creates no item and claims nothing", async () => {
    const sessionId = await seedSession();
    const rows = [
      { name: "an owner upload", id: () => uploadPngId() },
      { name: "another session's upload", id: async () => createSessionImageId(await seedSession()) },
      {
        name: "an upload already used",
        id: async () => {
          const id = await createSessionImageId(sessionId);
          await getPrisma().queueImage.update({ where: { id }, data: { usedAt: new Date() } });
          return id;
        },
      },
      {
        name: "an upload past the window",
        id: async () => {
          const id = await createSessionImageId(sessionId);
          await getPrisma().queueImage.update({ where: { id }, data: { createdAt: new Date(Date.now() - DAY_MS - 60_000) } });
          return id;
        },
      },
      { name: "a missing id", id: async () => randomUUID() },
    ];
    const missing = await postAsSession({ kind: "report", sessionId, title: "Shots", body: "See them.", attachmentIds: [randomUUID()] });
    for (const row of rows) {
      const own = await createSessionImageId(sessionId);
      const response = await postAsSession({ kind: "report", sessionId, title: "Shots", body: "See them.", attachmentIds: [own, await row.id()] });
      assert.deepEqual([response.statusCode, response.json()], [409, missing.json()], `${row.name}: ${response.body}`);
      assert.equal((await getPrisma().queueImage.findUniqueOrThrow({ where: { id: own } })).usedAt, null, row.name);
    }
    assert.equal(missing.json().error, "image_unavailable");
    assert.equal(await getPrisma().queueItem.count({ where: { sessionId } }), 0);
  });

  test("a post takes at most 8 images, each named once, and a secret-approval post takes none", async () => {
    const sessionId = await seedSession();
    const id = await createSessionImageId(sessionId);
    const rows = [
      { name: "nine images", body: { kind: "report", title: "Shots", body: "See them.", attachmentIds: Array.from({ length: 9 }, () => randomUUID()) } },
      { name: "one image named twice", body: { kind: "report", title: "Shots", body: "See them.", attachmentIds: [id, id.toUpperCase()] } },
      { name: "a secret-approval post", body: { kind: "secret-approval", requestId: randomUUID(), attachmentIds: [id] } },
    ];
    for (const row of rows) {
      const response = await postAsSession({ ...row.body, sessionId });
      assert.deepEqual([response.statusCode, response.json().error], [400, "invalid_input"], `${row.name}: ${response.body}`);
    }
    assert.equal((await getPrisma().queueImage.findUniqueOrThrow({ where: { id } })).usedAt, null);
    assert.equal(await getPrisma().queueItem.count({ where: { sessionId } }), 0);
  });

  test("two posts racing for one upload: one takes it, the other is refused with image_unavailable, and the upload is linked once", async () => {
    const sessionId = await seedSession();
    const id = await createSessionImageId(sessionId);
    const responses = await Promise.all([1, 2].map((n) => postAsSession({ kind: "report", sessionId, title: `Shots ${n}`, body: "See them.", attachmentIds: [id] })));
    const outcomes = responses.map((response) => [response.statusCode, response.statusCode === 201 ? "created" : response.json().error]).sort();
    assert.deepEqual(outcomes, [
      [201, "created"],
      [409, "image_unavailable"],
    ]);
    assert.equal(await getPrisma().queueItemImage.count({ where: { imageId: id } }), 1);
    assert.equal(await getPrisma().queueItem.count({ where: { sessionId } }), 1);
  });

  test("the queue CLI and MCP adapter refuse attachments at the monitor's own count and file size caps", () => {
    const library = readFileSync(QUEUE_OPS_SOURCE, "utf8");
    const getLibraryCap = (name: string) => Number(new RegExp(`^readonly ${name}=(\\d+)$`, "m").exec(library)?.[1]);
    const adapter: { tools?: { name: string; inputSchema: { properties: { attachments?: { maxItems?: number } } } }[] } = JSON.parse(
      /<<'JSON'[^\n]*\n([\s\S]*?)\nJSON\n/.exec(readFileSync(QUEUE_MCP_SOURCE, "utf8"))?.[1] ?? "{}",
    );
    const attachments = adapter.tools?.find((tool) => tool.name === "post")?.inputSchema.properties.attachments;

    assert.deepEqual(
      { cliCount: getLibraryCap("QUEUE_ATTACHMENTS_MAX"), cliBytes: getLibraryCap("QUEUE_ATTACHMENT_BYTES_MAX"), mcpCount: attachments?.maxItems },
      { cliCount: MAX_ATTACHMENTS, cliBytes: IMAGE_BYTES_MAX, mcpCount: MAX_ATTACHMENTS },
    );
  });
});

describe("owner's unclaimed upload cap", () => {
  async function getUnclaimedUsage(): Promise<{ count: number; bytes: number }> {
    const usage = await getPrisma().queueImage.aggregate({
      where: { uploaderSessionId: null, usedAt: null, createdAt: { gt: getUnusedCutoff(new Date()) } },
      _count: true,
      _sum: { bytes: true },
    });
    return { count: usage._count, bytes: usage._sum.bytes ?? 0 };
  }

  test("an upload past the owner's unclaimed count cap is refused and stores nothing; past-window and session uploads do not count", async () => {
    await deleteUnclaimed();
    await seedUploads(5, 1, { createdAt: new Date(Date.now() - DAY_MS - 60_000) });
    await seedUploads(UNCLAIMED_IMAGES_MAX.owner.count, UNCLAIMED_IMAGES_MAX.owner.bytes / UNCLAIMED_IMAGES_MAX.owner.count, { uploaderSessionId: await seedSession() });
    await seedUploads(UNCLAIMED_IMAGES_MAX.owner.count - 1 - (await getUnclaimedUsage()).count, 1);
    await uploadPngId("last-free.png");
    const before = getStoredNames().length;
    const response = await upload(IMAGE.png, "one-over.png", "image/png");
    assert.equal(response.statusCode, 429, response.body);
    assert.equal(response.json().error, "unclaimed_images_full");
    assert.equal(getStoredNames().length, before);
    await deleteUnclaimed();
  });

  test("an upload is taken up to the unclaimed byte cap and refused one byte past it", async () => {
    await deleteUnclaimed();
    const free = UNCLAIMED_IMAGES_MAX.owner.bytes - (await getUnclaimedUsage()).bytes;
    await seedUploads(1, free - IMAGE.png.length);
    await uploadPngId("exact-fit.png");
    await getPrisma().queueImage.deleteMany({ where: { id: trackedImageIds.at(-1) } });
    await getPrisma().queueImage.updateMany({ where: { id: trackedImageIds.at(-2) }, data: { bytes: free - IMAGE.png.length + 1 } });
    const response = await upload(IMAGE.png, "one-byte-over.png", "image/png");
    assert.equal(response.statusCode, 429, response.body);
    assert.equal(response.json().error, "unclaimed_images_full");
    await deleteUnclaimed();
  });

  test("session uploads, unclaimed or linked, take nothing from the owner's byte cap", async (t) => {
    await deleteUnclaimed();
    const uploader = await seedSession();
    await seedUploads(1, UNCLAIMED_IMAGES_MAX.owner.bytes, { uploaderSessionId: uploader });
    await seedUploads(1, UNCLAIMED_IMAGES_MAX.owner.bytes, { uploaderSessionId: uploader, usedAt: new Date() });
    const linkedId = trackedImageIds.at(-1);
    t.after(() => getPrisma().queueImage.deleteMany({ where: { id: linkedId } }));
    const free = UNCLAIMED_IMAGES_MAX.owner.bytes - (await getUnclaimedUsage()).bytes;
    await seedUploads(1, free - IMAGE.png.length);
    await uploadPngId("exact-fit-beside-sessions.png");
    await getPrisma().queueImage.deleteMany({ where: { id: trackedImageIds.at(-1) } });
    await getPrisma().queueImage.updateMany({ where: { id: trackedImageIds.at(-2) }, data: { bytes: free - IMAGE.png.length + 1 } });
    const response = await upload(IMAGE.png, "one-byte-over-beside-sessions.png", "image/png");
    assert.deepEqual([response.statusCode, response.json().error], [429, "unclaimed_images_full"], response.body);
    await deleteUnclaimed();
  });
});

describe("session upload pools", () => {
  // Session uploads inside the window (machine-wide) and every session byte kept, linked or unclaimed
  async function getSessionUsage(): Promise<{ count: number; bytes: number; totalBytes: number }> {
    const where = { uploaderSessionId: { not: null }, usedAt: null, createdAt: { gt: getUnusedCutoff(new Date()) } };
    const unclaimed = await getPrisma().queueImage.aggregate({ where, _count: true, _sum: { bytes: true } });
    const linked = await getPrisma().queueImage.aggregate({ where: { uploaderSessionId: { not: null }, usedAt: { not: null } }, _sum: { bytes: true } });
    const bytes = unclaimed._sum.bytes ?? 0;
    return { count: unclaimed._count, bytes, totalBytes: bytes + (linked._sum.bytes ?? 0) };
  }

  // Each arrange leaves its pool one PNG short of its cap; seeded rows of another session never count against the uploader's own pool
  const rows = [
    {
      name: "one session's unclaimed count",
      error: "session_unclaimed_full",
      arrange: (uploader: string) => seedUploads(UNCLAIMED_IMAGES_MAX.perSession.count - 1, 1, { uploaderSessionId: uploader }),
    },
    {
      name: "one session's unclaimed bytes",
      error: "session_unclaimed_full",
      arrange: (uploader: string) => seedUploads(1, UNCLAIMED_IMAGES_MAX.perSession.bytes - IMAGE.png.length, { uploaderSessionId: uploader }),
    },
    {
      name: "every session's unclaimed count",
      error: "all_sessions_unclaimed_full",
      arrange: async () => seedUploads(UNCLAIMED_IMAGES_MAX.allSessions.count - 1 - (await getSessionUsage()).count, 1, { uploaderSessionId: await seedSession() }),
    },
    {
      name: "every session's unclaimed bytes",
      error: "all_sessions_unclaimed_full",
      arrange: async () => seedUploads(1, UNCLAIMED_IMAGES_MAX.allSessions.bytes - (await getSessionUsage()).bytes - IMAGE.png.length, { uploaderSessionId: await seedSession() }),
    },
    {
      name: "every session byte kept, linked or unclaimed",
      error: "session_images_total_full",
      arrange: async () =>
        seedUploads(1, SESSION_IMAGES_BYTES_MAX - (await getSessionUsage()).totalBytes - IMAGE.png.length, { uploaderSessionId: await seedSession(), usedAt: new Date() }),
    },
  ];
  for (const row of rows) {
    test(`a session upload is taken up to ${row.name} and refused one past it with its own code, storing nothing; the owner's upload still is`, async () => {
      await deleteUnclaimed();
      const uploader = await seedSession();
      await row.arrange(uploader);
      await createSessionImageId(uploader, "last-fit.png");
      const before = { names: getStoredNames().length, rows: await getPrisma().queueImage.count() };
      await assert.rejects(createImage(imageDir, IMAGE.png, "one-over.png", uploader), { code: row.error });
      assert.deepEqual({ names: getStoredNames().length, rows: await getPrisma().queueImage.count() }, before);
      await uploadPngId("owner-beside-full-sessions.png");
      await getPrisma().queueImage.deleteMany({ where: { id: { in: trackedImageIds }, items: { none: {} } } });
    });
  }

  test("concurrent uploads from different sessions never pass the pool they share", async () => {
    await deleteUnclaimed();
    await seedUploads(UNCLAIMED_IMAGES_MAX.allSessions.count - 2 - (await getSessionUsage()).count, 1, { uploaderSessionId: await seedSession() });
    const uploaders = await Promise.all(Array.from({ length: 6 }, () => seedSession()));
    const results = await Promise.allSettled(uploaders.map((uploader) => createImage(imageDir, IMAGE.png, "race.png", uploader)));
    trackedImageIds.push(...results.flatMap((result) => (result.status === "fulfilled" ? [result.value.id] : [])));
    // a refusal carries its code; any other rejection reads as undefined and fails the comparison
    const outcomes = results.map((result) => (result.status === "fulfilled" ? "stored" : (result.reason as { code?: unknown }).code)).sort();
    assert.deepEqual(outcomes, [...Array(4).fill("all_sessions_unclaimed_full"), "stored", "stored"]);
    await deleteUnclaimed();
  });

  test("an upload naming no registered session is refused and stores nothing", async () => {
    const before = getStoredNames().length;
    await assert.rejects(createImage(imageDir, IMAGE.png, "stray.png", randomUUID()), { code: "unknown_session" });
    assert.equal(getStoredNames().length, before);
  });
});

describe("image serve", () => {
  const DISPOSITION_SHAPE = /^attachment; filename="([^"]+)"; filename\*=UTF-8''(\S+)$/;

  // A row as an upload leaves it, its label written past the upload schema → the serve route's own sanitizing is what is seen
  async function seedStoredImage(name: string, type: "png" | "gif" = "png"): Promise<string> {
    const id = randomUUID();
    trackedImageIds.push(id);
    await getPrisma().queueImage.create({ data: { id, name, type, bytes: IMAGE[type].length, width: 3, height: 2 } });
    writeFileSync(path.join(imageDir, `${id}.${type}`), IMAGE[type]);
    return id;
  }

  function getDownload(id: string, query = "?download=1"): Promise<LightMyRequestResponse> {
    return send("GET", `/api/queue/owner/images/${id}${query}`, undefined, {});
  }

  test("both dispositions serve the stored bytes with the sniffed type, nosniff, the same-origin resource policy and exactly the sandbox policy", async () => {
    const id = await seedStoredImage("x.png", "gif");
    const rows = [
      { name: "inline", query: "", disposition: `inline; filename="${id}.gif"` },
      { name: "download", query: "?download=1", disposition: `attachment; filename="${id}.gif"; filename*=UTF-8''x.png.gif` },
    ];
    for (const row of rows) {
      const response = await getDownload(id, row.query);
      assert.equal(response.statusCode, 200, `${row.name}: ${response.body}`);
      assert.deepEqual(
        {
          bytes: response.rawPayload,
          type: response.headers["content-type"],
          nosniff: response.headers["x-content-type-options"],
          resourcePolicy: response.headers["cross-origin-resource-policy"],
          contentPolicy: response.headers["content-security-policy"],
          disposition: response.headers["content-disposition"],
        },
        { bytes: IMAGE.gif, type: "image/gif", nosniff: "nosniff", resourcePolicy: "same-origin", contentPolicy: "default-src 'none'; sandbox", disposition: row.disposition },
        row.name,
      );
    }
  });

  test("a download is named from the label stripped of control, quote, slash and leading-dot characters, its extension forced to the sniffed type, with a <uuid>.<ext> ASCII fallback", async () => {
    const rows = [
      { name: "a document extension", label: "x.html", saved: "x.html.png" },
      { name: "the sniffed extension in another letter case", label: "Shot.PNG", saved: "Shot.PNG" },
      { name: "path, quote and backslash characters", label: '..\\..\\etc/"pass\'wd".png', saved: "etcpasswd.png" },
      { name: "control characters and a line break", label: "line\r\nbreak\u0007\u202e.png", saved: "linebreak.png" },
      { name: "a hidden-file label", label: ".profile", saved: "profile.png" },
      { name: "a label with nothing left", label: "../..", saved: null },
      { name: "a non-ASCII label", label: "스크린샷 1.png", saved: "스크린샷 1.png" },
    ];
    for (const row of rows) {
      const id = await seedStoredImage(row.label);
      const disposition = String((await getDownload(id)).headers["content-disposition"]);
      const [, fallback, encoded] = DISPOSITION_SHAPE.exec(disposition) ?? [];
      assert.deepEqual([fallback, decodeURIComponent(encoded ?? "")], [`${id}.png`, row.saved ?? `${id}.png`], `${row.name}: ${disposition}`);
    }
  });

  test("a download's filename* is the saved name percent-encoded byte by byte, with the sub-delims encodeURIComponent leaves raw escaped too", async () => {
    const rows = [
      { name: "a non-ASCII label with a space", label: "스크린샷 1.png", encoded: "%EC%8A%A4%ED%81%AC%EB%A6%B0%EC%83%B7%201.png" },
      { name: "parentheses, bang and star", label: "report (final)!*.png", encoded: "report%20%28final%29%21%2A.png" },
      { name: "an accent, a semicolon and a percent sign", label: "café;100%.png", encoded: "caf%C3%A9%3B100%25.png" },
    ];
    for (const row of rows) {
      const id = await seedStoredImage(row.label);
      const disposition = (await getDownload(id)).headers["content-disposition"];
      assert.equal(disposition, `attachment; filename="${id}.png"; filename*=UTF-8''${row.encoded}`, row.name);
    }
  });

  test("a query parameter other than the download flag, or another flag value, is refused", async () => {
    const id = await seedStoredImage("shot.png");
    for (const query of ["?download=1&inline=1", "?name=x.html", "?download=true", "?download=1&download=1"]) {
      const response = await getDownload(id, query);
      assert.deepEqual([response.statusCode, response.json().error], [400, "invalid_input"], `${query}: ${response.body}`);
    }
  });

  test("an unknown id answers 404 and a malformed id 400", async () => {
    assert.equal((await send("GET", `/api/queue/owner/images/${randomUUID()}`, undefined, {})).statusCode, 404);
    assert.equal((await send("GET", "/api/queue/owner/images/..%2F..%2Fetc%2Fpasswd", undefined, {})).statusCode, 400);
  });
});

describe("images on a send", () => {
  test("every copy of one send carries the same images, in the order sent, in the item view and the history read", async () => {
    const targets = [await seedSession(), await seedSession()];
    const ids = [await uploadPngId("first.png"), await uploadPngId("second.png")];
    const sent = await send("POST", "/api/queue/owner/messages/send", { sessionIds: targets, text: "Fix the header.", attachmentIds: ids });
    assert.equal(sent.statusCode, 201, sent.body);
    for (const created of sent.json().items) {
      const view = (await send("GET", `/api/queue/owner/items/${created.id}`, undefined, {})).json();
      assert.deepEqual(view.attachments.map((image: { id: string; name: string }) => [image.id, image.name]), [[ids[0], "first.png"], [ids[1], "second.png"]]);
    }
    const history = (await send("GET", `/api/queue/owner/orders?sessionIds=${targets[0]}`, undefined, {})).json();
    assert.deepEqual(history.items[0].attachments.map((image: { id: string }) => image.id), ids);
  });

  test("a send naming an image it cannot take creates nothing and leaves its other images free", async () => {
    const target = await seedSession();
    const used = await uploadPngId();
    assert.equal((await send("POST", "/api/queue/owner/messages/send", { sessionIds: [target], text: "First.", attachmentIds: [used] })).statusCode, 201);
    const old = await uploadPngId();
    await getPrisma().queueImage.update({ where: { id: old }, data: { createdAt: new Date(Date.now() - DAY_MS - 60_000) } });
    const rows = [
      { name: "an image another send already used", taken: used },
      { name: "an upload older than the clean-up window", taken: old },
      { name: "an id no upload has", taken: randomUUID() },
    ];
    for (const row of rows) {
      const free = await uploadPngId();
      const before = await getPrisma().queueItem.count({ where: { sessionId: target } });
      const response = await send("POST", "/api/queue/owner/messages/send", { sessionIds: [target], text: "Second.", attachmentIds: [free, row.taken] });
      assert.equal(response.statusCode, 409, `${row.name}: ${response.body}`);
      assert.equal(response.json().error, "image_unavailable", row.name);
      assert.equal(await getPrisma().queueItem.count({ where: { sessionId: target } }), before, row.name);
      assert.equal((await getPrisma().queueImage.findUniqueOrThrow({ where: { id: free } })).usedAt, null, row.name);
    }
  });

  test("a send takes at most 8 images, each named once, and never images without text", async () => {
    const target = await seedSession();
    const ids = Array.from({ length: 9 }, () => randomUUID());
    const rows = [
      { name: "9 images", body: { sessionIds: [target], text: "Look.", attachmentIds: ids }, path: "attachmentIds" },
      { name: "one image twice", body: { sessionIds: [target], text: "Look.", attachmentIds: [ids[0], ids[0]] }, path: "attachmentIds" },
      { name: "images with a blank text", body: { sessionIds: [target], text: "  ", attachmentIds: [ids[0]] }, path: "text" },
    ];
    for (const row of rows) {
      const response = await send("POST", "/api/queue/owner/messages/send", row.body);
      assert.equal(response.statusCode, 400, `${row.name}: ${response.body}`);
      assert.deepEqual(response.json().issues.map((issue: { path: string }) => issue.path), [row.path], row.name);
    }
  });
});

describe("images on a report reply", () => {
  test("a reply links its images to the report", async () => {
    const reportId = await seedReport(await seedSession());
    const id = await uploadPngId("marked.png");
    const response = await send("POST", `/api/queue/owner/items/${reportId}/reply`, { text: "See the red box.", attachmentIds: [id] });
    assert.equal(response.statusCode, 200, response.body);
    const view = (await send("GET", `/api/queue/owner/items/${reportId}`, undefined, {})).json();
    assert.deepEqual(view.attachments.map((image: { id: string }) => image.id), [id]);
  });

  test("a reply that loses the open race links nothing and leaves its image free", async () => {
    const reportId = await seedReport(await seedSession(), { status: "seen" });
    const id = await uploadPngId();
    const response = await send("POST", `/api/queue/owner/items/${reportId}/reply`, { text: "Too late.", attachmentIds: [id] });
    assert.equal(response.statusCode, 409, response.body);
    assert.equal((await getPrisma().queueImage.findUniqueOrThrow({ where: { id } })).usedAt, null);
    assert.equal(await getPrisma().queueItemImage.count({ where: { itemId: reportId } }), 0);
  });
});

describe("images on a decision answer", () => {
  const getAttachedIds = (view: { attachments: Array<{ id: string }> }) => view.attachments.map((image) => image.id);

  test("an answer's images, an approval's included, reach the owner's item view, the done list and the session", async () => {
    for (const isApprovalClass of [false, true]) {
      const sessionId = await seedSession();
      const decisionId = await seedDecision(sessionId, { isApprovalClass });
      const id = await uploadPngId("marked.png");
      const response = await send("POST", `/api/queue/owner/items/${decisionId}/answer`, { code: "R1", text: "See the red box.", attachmentIds: [id] });
      assert.equal(response.statusCode, 200, `approval ${isApprovalClass}: ${response.body}`);
      const ownerView = (await send("GET", `/api/queue/owner/items/${decisionId}`, undefined, {})).json();
      const done = (await send("GET", `/api/queue/owner/orders?kind=item&sessionIds=${sessionId}`, undefined, {})).json();
      const session = (await send("GET", `/api/queue/items/${decisionId}?sessionId=${sessionId}`, undefined, {})).json();
      assert.deepEqual(
        [getAttachedIds(ownerView), getAttachedIds(done.items[0]), session.attachments.map((image: { path: string }) => image.path)],
        [[id], [id], [path.join(imageDir, `${id}.png`)]],
        `approval ${isApprovalClass}`,
      );
    }
  });

  test("an answer with images is refused on a secret-approval item, and with neither a code nor a text", async () => {
    const sessionId = await seedSession();
    const rows = [
      { name: "a secret-approval item", seed: { isApprovalClass: true, secretRequestId: randomUUID() }, body: { code: "R1" }, error: "free_text_not_allowed", reason: "this item takes an option code only" },
      { name: "neither a code nor a text", seed: {}, body: {}, error: "invalid_input", reason: "an option code or free text is required" },
    ];
    for (const row of rows) {
      const decisionId = await seedDecision(sessionId, row.seed);
      const id = await uploadPngId();
      const response = await send("POST", `/api/queue/owner/items/${decisionId}/answer`, { ...row.body, attachmentIds: [id] });
      assert.equal(response.statusCode, 400, `${row.name}: ${response.body}`);
      const { error, reason, issues } = response.json();
      assert.deepEqual([error, reason ?? issues[0].message], [row.error, row.reason], row.name);
      assert.equal((await getPrisma().queueItem.findUniqueOrThrow({ where: { id: decisionId } })).status, "open", row.name);
      assert.equal((await getPrisma().queueImage.findUniqueOrThrow({ where: { id } })).usedAt, null, row.name);
    }
  });

  test("an answer naming an image it cannot take records no answer", async () => {
    const sessionId = await seedSession();
    const decisionId = await seedDecision(sessionId);
    const response = await send("POST", `/api/queue/owner/items/${decisionId}/answer`, { code: "R2", text: "Drop it.", attachmentIds: [randomUUID()] });
    assert.equal(response.statusCode, 409, response.body);
    assert.equal(response.json().error, "image_unavailable");
    const item = await getPrisma().queueItem.findUniqueOrThrow({ where: { id: decisionId } });
    assert.deepEqual([item.status, item.answerCode, item.answerText, item.answeredAt], ["open", null, null, null]);
  });

  test("an answer that loses the open race links nothing and leaves its image free", async () => {
    const decisionId = await seedDecision(await seedSession(), { status: "answered" });
    const id = await uploadPngId();
    const response = await send("POST", `/api/queue/owner/items/${decisionId}/answer`, { code: "R1", attachmentIds: [id] });
    assert.equal(response.statusCode, 409, response.body);
    assert.equal((await getPrisma().queueImage.findUniqueOrThrow({ where: { id } })).usedAt, null);
    assert.equal(await getPrisma().queueItemImage.count({ where: { itemId: decisionId } }), 0);
  });
});

describe("uploader binding", () => {
  // Every owner act names an upload of the item's own session → even that session's image is never the owner's to claim
  const rows = [
    {
      name: "a send",
      act: (target: string, imageId: string) => send("POST", "/api/queue/owner/messages/send", { sessionIds: [target], text: "Look.", attachmentIds: [imageId] }),
      statuses: [],
    },
    {
      name: "a reply",
      act: async (target: string, imageId: string) => send("POST", `/api/queue/owner/items/${await seedReport(target)}/reply`, { text: "See it.", attachmentIds: [imageId] }),
      statuses: ["open"],
    },
    {
      name: "an answer",
      act: async (target: string, imageId: string) =>
        send("POST", `/api/queue/owner/items/${await seedDecision(target)}/answer`, { code: "R1", text: "See it.", attachmentIds: [imageId] }),
      statuses: ["open"],
    },
  ];
  for (const row of rows) {
    test(`${row.name} naming a session's upload is refused as a missing image, records and links nothing, and leaves the upload unclaimed`, async () => {
      const target = await seedSession();
      const imageId = await createSessionImageId(target);
      const response = await row.act(target, imageId);
      const missing = await row.act(await seedSession(), randomUUID());
      assert.equal(response.statusCode, 409, response.body);
      assert.equal(response.json().error, "image_unavailable");
      assert.deepEqual(response.json(), missing.json());
      const items = await getPrisma().queueItem.findMany({ where: { sessionId: target }, select: { status: true } });
      assert.deepEqual(items.map((item) => item.status), row.statuses);
      assert.equal((await getPrisma().queueImage.findUniqueOrThrow({ where: { id: imageId } })).usedAt, null);
      assert.equal(await getPrisma().queueItemImage.count({ where: { imageId } }), 0);
    });
  }
});

describe("images on the session-side read", () => {
  test("the owning session gets each image's absolute file path; another session gets nothing", async () => {
    const owner = await seedSession();
    const id = await uploadPngId();
    const sent = (await send("POST", "/api/queue/owner/messages/send", { sessionIds: [owner], text: "Fix it.", attachmentIds: [id] })).json();
    const itemId = sent.items[0].id;
    const own = await send("GET", `/api/queue/items/${itemId}?sessionId=${owner}`, undefined, {});
    assert.equal(own.statusCode, 200, own.body);
    assert.deepEqual(own.json().attachments.map((image: { path: string }) => image.path), [path.join(imageDir, `${id}.png`)]);
    const other = await send("GET", `/api/queue/items/${itemId}?sessionId=${await seedSession()}`, undefined, {});
    assert.equal(other.statusCode, 404);
  });

  test("a session gets its own uploads on its item as ids and names only and the owner's answer images as files; the owner views mark whose upload each is", async () => {
    await deleteUnclaimed();
    const sessionId = await seedSession();
    const uploadId = await createSessionImageId(sessionId, "failing-test.png");
    const posted = await postAsSession({ kind: "decision", sessionId, title: "Keep the index?", body: "See the shot.", options: OPTIONS, recommendedCode: "R1", attachmentIds: [uploadId] });
    assert.equal(posted.statusCode, 201, posted.body);
    const itemId = posted.json().id;
    const ownerId = await uploadPngId("marked.png");
    const answered = await send("POST", `/api/queue/owner/items/${itemId}/answer`, { code: "R1", text: "See the red box.", attachmentIds: [ownerId] });
    assert.equal(answered.statusCode, 200, answered.body);

    const session = (await send("GET", `/api/queue/items/${itemId}?sessionId=${sessionId}`, undefined, {})).json();
    const ownerView = (await send("GET", `/api/queue/owner/items/${itemId}`, undefined, {})).json();
    const done = (await send("GET", `/api/queue/owner/orders?kind=item&sessionIds=${sessionId}`, undefined, {})).json();
    const getMarks = (view: { attachments: Array<{ id: string; uploader: string }> }) => view.attachments.map((image) => [image.id, image.uploader]);
    assert.deepEqual(session.uploads, [{ id: uploadId, name: "failing-test.png" }]);
    assert.deepEqual(session.attachments.map((image: { id: string; path: string }) => [image.id, image.path]), [[ownerId, path.join(imageDir, `${ownerId}.png`)]]);
    assert.deepEqual([getMarks(ownerView), getMarks(done.items[0])], [
      [[uploadId, "session"], [ownerId, "owner"]],
      [[uploadId, "session"], [ownerId, "owner"]],
    ]);
  });
});

describe("session files", () => {
  beforeEach(deleteUnclaimed);

  const TEXT = Buffer.from("Build log\n\tstep 1 passed\r\nstep 2 passed\n스텝 3 통과\n");
  const PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n");
  const credential = `${["pass", "word"].join("")} = correct-horse-battery`;

  async function uploadFileId(sessionId: string, bytes: Buffer, name: string): Promise<string> {
    const response = await uploadAsSession(sessionId, bytes, name);
    assert.equal(response.statusCode, 201, `${name}: ${response.body}`);
    return response.json().id;
  }

  function getServed(id: string, query = ""): Promise<LightMyRequestResponse> {
    return send("GET", `/api/queue/owner/images/${id}${query}`, undefined, {});
  }

  test("a text file of each allowed kind is stored as text with no pixel size, and a post links it beside an image", async () => {
    const sessionId = await seedSession();
    const names = ["notes.txt", "README.md", "result.json", "rows.csv", "run.log", "main.ts", "build.sh", "Query.SQL"];
    const ids: string[] = [];
    for (const name of names) {
      const response = await uploadAsSession(sessionId, TEXT, name);
      assert.equal(response.statusCode, 201, `${name}: ${response.body}`);
      assert.deepEqual([response.json().type, response.json().width, response.json().height, response.json().uploader], ["text", 0, 0, "session"], name);
      ids.push(response.json().id);
    }
    const imageId = await createSessionImageId(sessionId);
    const posted = await postAsSession({ kind: "report", sessionId, title: "Build finished", body: "Logs attached.", attachmentIds: [imageId, ids[0], ids[1]] });
    assert.equal(posted.statusCode, 201, posted.body);
    const view = (await send("GET", `/api/queue/owner/items/${posted.json().id}`, undefined, {})).json();
    assert.deepEqual(view.attachments.map((file: { type: string }) => file.type), ["png", "text", "text"]);
    assert.deepEqual(getStoredNames().filter((name) => name.startsWith(ids[0])), [`${ids[0]}.txt`]);
  });

  test("a PDF is stored as pdf", async () => {
    const response = await uploadAsSession(await seedSession(), PDF, "plan.pdf");
    assert.equal(response.statusCode, 201, response.body);
    assert.deepEqual([response.json().type, response.json().width, response.json().height], ["pdf", 0, 0]);
  });

  test("a file is always served as a download with its own type, nosniff and the sandbox policy, with or without the download flag", async () => {
    const sessionId = await seedSession();
    const rows = [
      { name: "a Markdown file", id: await uploadFileId(sessionId, TEXT, "README.md"), bytes: TEXT, type: "text/plain; charset=utf-8", saved: "README.md", stored: "txt" },
      { name: "a source file", id: await uploadFileId(sessionId, TEXT, "main.ts"), bytes: TEXT, type: "text/plain; charset=utf-8", saved: "main.ts", stored: "txt" },
      { name: "a PDF", id: await uploadFileId(sessionId, PDF, "Plan v2.pdf"), bytes: PDF, type: "application/pdf", saved: "Plan%20v2.pdf", stored: "pdf" },
    ];
    for (const row of rows) {
      for (const query of ["", "?download=1"]) {
        const response = await getServed(row.id, query);
        assert.equal(response.statusCode, 200, `${row.name}${query}: ${response.body}`);
        assert.deepEqual(
          {
            bytes: response.rawPayload,
            type: response.headers["content-type"],
            nosniff: response.headers["x-content-type-options"],
            contentPolicy: response.headers["content-security-policy"],
            disposition: response.headers["content-disposition"],
          },
          {
            bytes: row.bytes,
            type: row.type,
            nosniff: "nosniff",
            contentPolicy: "default-src 'none'; sandbox",
            disposition: `attachment; filename="${row.id}.${row.stored}"; filename*=UTF-8''${row.saved}`,
          },
          `${row.name}${query}`,
        );
      }
    }
  });

  test("an extension outside the allowlist, bytes that do not fit the extension, an empty file or one past its size is refused and stores nothing", async () => {
    const sessionId = await seedSession();
    const rows = [
      { name: "a web page", bytes: Buffer.from("<html><script>1</script></html>"), file: "page.html", status: 415, error: "unsupported_file" },
      { name: "a vector image", bytes: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>"), file: "logo.svg", status: 415, error: "unsupported_file" },
      { name: "a program", bytes: Buffer.from("MZ\u0090\u0000"), file: "tool.exe", status: 415, error: "unsupported_file" },
      { name: "no extension", bytes: TEXT, file: "Makefile", status: 415, error: "unsupported_file" },
      { name: "text named as an image", bytes: TEXT, file: "shot.png", status: 415, error: "unsupported_image" },
      { name: "a NUL byte in text", bytes: Buffer.from("line one\u0000line two"), file: "notes.txt", status: 415, error: "file_content_mismatch" },
      { name: "an escape character in text", bytes: Buffer.from("red \u001b[31mtext"), file: "run.log", status: 415, error: "file_content_mismatch" },
      { name: "bytes that are not UTF-8", bytes: Buffer.from([0x68, 0x69, 0xff, 0xfe]), file: "notes.txt", status: 415, error: "file_content_mismatch" },
      { name: "an empty text file", bytes: Buffer.alloc(0), file: "notes.txt", status: 415, error: "file_content_mismatch" },
      { name: "text named as a PDF", bytes: TEXT, file: "plan.pdf", status: 415, error: "file_content_mismatch" },
      { name: "a PDF named as text", bytes: Buffer.concat([PDF, Buffer.from([0x00, 0xff])]), file: "plan.txt", status: 415, error: "file_content_mismatch" },
      { name: "text one byte past its cap", bytes: Buffer.alloc(1024 * 1024 + 1, "a"), file: "big.txt", status: 422, error: "file_too_large" },
    ];
    for (const row of rows) {
      const before = { names: getStoredNames().length, rows: await getPrisma().queueImage.count({ where: { uploaderSessionId: sessionId } }) };
      const response = await uploadAsSession(sessionId, row.bytes, row.file);
      assert.deepEqual([response.statusCode, response.json().error], [row.status, row.error], `${row.name}: ${response.body}`);
      assert.deepEqual({ names: getStoredNames().length, rows: await getPrisma().queueImage.count({ where: { uploaderSessionId: sessionId } }) }, before, row.name);
    }
  });

  test("a text file at exactly its cap is taken", async () => {
    await uploadFileId(await seedSession(), Buffer.alloc(1024 * 1024, "a"), "big.txt");
  });

  test("a file whose text matches a credential pattern is refused naming only the pattern code, and stores nothing", async () => {
    const sessionId = await seedSession();
    const rows = [
      { name: "a text file", bytes: Buffer.from(`deploy notes\nthe db ${credential}\n`), file: "notes.md" },
      { name: "a PDF's readable text", bytes: Buffer.concat([PDF, Buffer.from(`% the db ${credential}\n`)]), file: "notes.pdf" },
    ];
    for (const row of rows) {
      const before = getStoredNames().length;
      const response = await uploadAsSession(sessionId, row.bytes, row.file);
      assert.deepEqual([response.statusCode, response.json().error, response.json().pattern], [422, "secret_match", "SEC-013"], `${row.name}: ${response.body}`);
      assert.ok(!response.body.includes("correct-horse-battery"), row.name);
      assert.equal(getStoredNames().length, before, row.name);
    }
  });

  test("the owner's upload route still takes images only", async () => {
    const response = await upload(TEXT, "notes.txt", "application/octet-stream");
    assert.deepEqual([response.statusCode, response.json().error], [415, "unsupported_image"]);
  });
});
