// Generates src/server/queue/confusables.json from the pinned UTS #39 confusables.txt and records its hash in the provenance.
// Usage (in monitor/): npx tsx scripts/generate-confusables.ts <path to confusables.txt>

import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

import { canReachSkeleton } from "../src/server/queue/name-key.js";

const DATA_URL = new URL("../src/server/queue/confusables.json", import.meta.url);
const PROVENANCE_URL = new URL("../src/server/queue/confusables.provenance.json", import.meta.url);

interface Provenance {
  source: { unicodeVersion: string; sha256: string };
  data: { file: string; sha256: string; bytes: number; entries: number };
}

const sha256 = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");

async function main(sourcePath: string | undefined): Promise<void> {
  if (sourcePath === undefined) throw new Error("usage: generate-confusables.ts <path to confusables.txt>");
  const provenance: Provenance = JSON.parse(await readFile(PROVENANCE_URL, "utf8"));
  const source = await readFile(sourcePath);
  if (sha256(source) !== provenance.source.sha256) {
    throw new Error(`source sha256 differs from the pinned ${provenance.source.unicodeVersion} file (${sourcePath}) → update the provenance source block first`);
  }
  const prototypes = getPrototypes(source.toString("utf8"));
  const lines = [...prototypes].map(([char, prototype]) => `${toJson(char)}:${toJson(prototype)}`);
  const data = `{\n${lines.join(",\n")}\n}\n`;
  provenance.data = { file: "confusables.json", sha256: sha256(data), bytes: Buffer.byteLength(data), entries: prototypes.size };
  await writeFile(DATA_URL, data);
  await writeFile(PROVENANCE_URL, `${JSON.stringify(provenance, null, 2)}\n`);
}

// "SRC ; TARGET… ; MA # comment" → source character → prototype, kept only where step 5 can see the source
function getPrototypes(text: string): Map<string, string> {
  const prototypes = new Map<string, string>();
  for (const line of text.split("\n")) {
    const fields = line.split("#")[0].split(";").map((field) => field.trim());
    if (fields.length < 2 || fields[0] === "") continue;
    const char = toText(fields[0]);
    if (canReachSkeleton(char)) prototypes.set(char, toText(fields[1]));
  }
  return prototypes;
}

function toText(hex: string): string {
  return String.fromCodePoint(...hex.split(/\s+/u).map((point) => Number.parseInt(point, 16)));
}

// ASCII-only data file → no invisible, bidi or combining character is ever written into the repository raw
function toJson(text: string): string {
  return JSON.stringify(text).replace(/[^\x20-\x7e]/gu, (char) => Array.from({ length: char.length }, (_, index) => `\\u${char.charCodeAt(index).toString(16).toUpperCase().padStart(4, "0")}`).join(""));
}

await main(process.argv[2]);
