// Image type and pixel size read from a file's own first bytes: PNG, JPEG, WebP and GIF only, anything else null.
// The declared Content-Type and the file name are never consulted → a renamed PDF or SVG never passes as an image.

import type { QueueImageType } from "../../generated/prisma/client.js";

export interface ImageFacts {
  type: QueueImageType;
  width: number;
  height: number;
}

type PixelSize = Pick<ImageFacts, "width" | "height">;

/**
 * Canvas an upload may declare → a phone drawing the thumbnails or the viewer, or a session reading the file, never decodes past it.
 * The owner's bound also bounds the int4 queue_images.width / height; a session's is tighter → 8 cards of its images stay drawable on a phone.
 */
export const PIXEL_MAX = {
  owner: { side: 16_384, area: 50_000_000 },
  session: { side: 8_192, area: 25_000_000 },
} as const;

/** A session's animated GIF, WebP or PNG, counted by a walk of its blocks without decoding → its decoded frames stay bounded. */
export const ANIMATION_MAX = { frames: 100, framePixels: 100_000_000 } as const;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// Start-of-frame markers carrying the frame size (C4 DHT, C8 JPG, CC DAC excluded)
const JPEG_FRAME_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
// TEM and RST0–RST7 stand alone, with no length field
const JPEG_STANDALONE_MARKERS = new Set([0x01, 0xd0, 0xd1, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7]);
const READERS: ReadonlyArray<(bytes: Buffer) => ImageFacts | null> = [readPng, readJpeg, readWebp, readGif];

/** The image the bytes hold, or null when they hold none of the four types or a size of zero. */
export function getImageFacts(bytes: Buffer): ImageFacts | null {
  for (const read of READERS) {
    const facts = read(bytes);
    if (facts !== null) return facts.width > 0 && facts.height > 0 ? facts : null;
  }
  return null;
}

export function isWithinPixelMax(size: PixelSize, max: { side: number; area: number }): boolean {
  return size.width <= max.side && size.height <= max.side && size.width * size.height <= max.area;
}

/** Frames × the largest area any frame or the canvas declares, against ANIMATION_MAX; a still image is one frame. */
export function isWithinAnimationMax(bytes: Buffer, facts: ImageFacts): boolean {
  const animation = getAnimation(bytes, facts);
  if (animation === null) return true;
  return animation.count <= ANIMATION_MAX.frames && animation.count * animation.area <= ANIMATION_MAX.framePixels;
}

function getAnimation(bytes: Buffer, facts: ImageFacts): { count: number; area: number } | null {
  const area = facts.width * facts.height;
  if (facts.type === "gif") return getGifFrames(bytes, facts);
  if (facts.type === "webp") return { count: getWebpFrameCount(bytes), area };
  if (facts.type === "png") return { count: getPngFrameCount(bytes, facts), area };
  return null;
}

function readPng(bytes: Buffer): ImageFacts | null {
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE) || bytes.toString("latin1", 12, 16) !== "IHDR") return null;
  return { type: "png", width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

// Walks the marker segments up to the first frame header; scan data before it → not a readable JPEG
function readJpeg(bytes: Buffer): ImageFacts | null {
  if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt8(2) !== 0xff) return null;
  let offset = 2;
  while (offset + 9 <= bytes.length) {
    if (bytes.readUInt8(offset) !== 0xff) return null;
    const marker = bytes.readUInt8(offset + 1);
    if (JPEG_FRAME_MARKERS.has(marker)) return { type: "jpeg", height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) };
    if (marker === 0xda || marker === 0xd9) return null;
    offset += marker === 0xff ? 1 : JPEG_STANDALONE_MARKERS.has(marker) ? 2 : 2 + bytes.readUInt16BE(offset + 2);
  }
  return null;
}

function readWebp(bytes: Buffer): ImageFacts | null {
  if (bytes.length < 30 || bytes.toString("latin1", 0, 4) !== "RIFF" || bytes.toString("latin1", 8, 12) !== "WEBP") return null;
  const size = getWebpSize(bytes);
  return size === null ? null : { type: "webp", ...size };
}

// The first chunk names the bitstream: lossy (VP8), lossless (VP8L) or extended (VP8X)
function getWebpSize(bytes: Buffer): PixelSize | null {
  const chunk = bytes.toString("latin1", 12, 16);
  if (chunk === "VP8 " && bytes.readUIntBE(23, 3) === 0x9d012a) {
    return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === "VP8L" && bytes.readUInt8(20) === 0x2f) {
    const bits = bytes.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (chunk === "VP8X") return { width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 };
  return null;
}

function readGif(bytes: Buffer): ImageFacts | null {
  const signature = bytes.toString("latin1", 0, 6);
  if (bytes.length < 10 || (signature !== "GIF87a" && signature !== "GIF89a")) return null;
  return { type: "gif", width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
}

// Blocks after the screen descriptor: each image descriptor (0x2C) a frame, each extension (0x21) skipped; the trailer or any other byte ends the walk
function getGifFrames(bytes: Buffer, facts: ImageFacts): { count: number; area: number } {
  const extent = { count: 0, width: facts.width, height: facts.height };
  if (bytes.length < 13) return { count: 0, area: 0 };
  let offset = 13 + getGifColorTableBytes(bytes.readUInt8(10));
  while (offset < bytes.length) {
    const introducer = bytes.readUInt8(offset);
    if (introducer === 0x2c && offset + 10 <= bytes.length) {
      extent.count += 1;
      extent.width = Math.max(extent.width, bytes.readUInt16LE(offset + 1) + bytes.readUInt16LE(offset + 5));
      extent.height = Math.max(extent.height, bytes.readUInt16LE(offset + 3) + bytes.readUInt16LE(offset + 7));
      // descriptor, local colour table, LZW minimum code size
      offset += 10 + getGifColorTableBytes(bytes.readUInt8(offset + 9)) + 1;
    } else if (introducer === 0x21) offset += 2;
    else break;
    offset = skipGifSubBlocks(bytes, offset);
  }
  return { count: extent.count, area: extent.width * extent.height };
}

// a packed field's colour-table flag (bit 7) and size (bits 0–2) → the table's byte length
function getGifColorTableBytes(packed: number): number {
  return (packed & 0x80) === 0 ? 0 : 3 * 2 ** ((packed & 0x07) + 1);
}

function skipGifSubBlocks(bytes: Buffer, start: number): number {
  let offset = start;
  while (offset < bytes.length) {
    const size = bytes.readUInt8(offset);
    offset += 1 + size;
    if (size === 0) break;
  }
  return offset;
}

// RIFF chunks after the form type, each padded to an even length; every ANMF chunk one frame
function getWebpFrameCount(bytes: Buffer): number {
  let frames = 0;
  for (let offset = 12; offset + 8 <= bytes.length; ) {
    if (bytes.toString("latin1", offset, offset + 4) === "ANMF") frames += 1;
    const size = bytes.readUInt32LE(offset + 4);
    offset += 8 + size + (size % 2);
  }
  return Math.max(frames, 1);
}

/**
 * APNG frames: the larger of the acTL count (read before the first IDAT, as a player reads it) and the fcTL chunks present → an acTL
 * claiming fewer frames than it holds is bounded by the chunks, and one cut short has no known count → Infinity, refused.
 * A whole fcTL under 26 bytes, of zero size or outside the header canvas → Infinity, refused; so frames × the header's area bounds the
 * decoded pixels without trusting the decoder. A chunk running past the end stops the walk.
 */
function getPngFrameCount(bytes: Buffer, canvas: PixelSize): number {
  const frames = { declared: 0, controls: 0, isImageDataSeen: false };
  for (let offset = 8; offset + 8 <= bytes.length; ) {
    const size = bytes.readUInt32BE(offset);
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    const isWhole = offset + 8 + size <= bytes.length;
    if (type === "acTL" && !frames.isImageDataSeen) {
      if (!isWhole || size < 8) return Infinity;
      frames.declared = bytes.readUInt32BE(offset + 8);
    }
    if (!isWhole) break;
    if (type === "fcTL" && !isPngFrameInCanvas(bytes.subarray(offset + 8, offset + 8 + size), canvas)) return Infinity;
    if (type === "fcTL") frames.controls += 1;
    if (type === "IDAT") frames.isImageDataSeen = true;
    offset += 12 + size;
  }
  return Math.max(frames.declared, frames.controls, 1);
}

// fcTL data: sequence number, width, height, x and y offset (uint32 each), then delays, dispose and blend → 26 bytes
function isPngFrameInCanvas(control: Buffer, canvas: PixelSize): boolean {
  if (control.length < 26) return false;
  const frame = { width: control.readUInt32BE(4), height: control.readUInt32BE(8), x: control.readUInt32BE(12), y: control.readUInt32BE(16) };
  return frame.width > 0 && frame.height > 0 && frame.x + frame.width <= canvas.width && frame.y + frame.height <= canvas.height;
}
