#!/usr/bin/env node
// Copies the browser files the monitor shell serves under public/assets/vendor/npm/ out of their npm tarballs.
// Usage (in monitor/): npm run vendor:assets
//
// public/assets/vendor/npm/vendor-assets.json lists each package, its version and the tarball paths to copy.
// Each tarball is fetched with `npm pack`, checked against the recorded tarball_integrity (an empty value is
// filled in from the registry, for a new or upgraded entry), and every listed file lands flat at
// assets/vendor/npm/<package>@<version>/<file name>. The sidecar is then rewritten with each copy's sha256, and
// any directory under npm/ that no entry names is removed. Network is needed only here: the shell, the tests
// and an install read the committed copies.
//
// Every entry is checked for its shape before anything is fetched, and each recursive delete first checks that its
// target lies below the vendor root (or is the script's own work folder): vendor-assets-paths.mjs.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { WORK_DIR_PREFIX, assertEntryShape, getEntryDir, getPathBelow, getWorkDir } from "./vendor-assets-paths.mjs";

const VENDOR_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "public", "assets", "vendor", "npm");
const SIDECAR = join(VENDOR_ROOT, "vendor-assets.json");

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function fetchTarball(entry, workDir) {
  const spec = `${entry.package}@${entry.version}`;
  const [packed] = JSON.parse(execFileSync("npm", ["pack", spec, "--json", "--pack-destination", workDir], { encoding: "utf8" }));
  if (entry.tarball_integrity && packed.integrity !== entry.tarball_integrity) {
    throw new Error(`${spec}: registry tarball ${packed.integrity} differs from the recorded ${entry.tarball_integrity}`);
  }
  entry.tarball_integrity = packed.integrity;
  const extracted = join(workDir, packed.filename.replace(/\.tgz$/, ""));
  mkdirSync(extracted);
  execFileSync("tar", ["-xzf", join(workDir, packed.filename), "-C", extracted]);
  return join(extracted, "package");
}

function copyEntry(entry, workDir) {
  const source = fetchTarball(entry, workDir);
  const target = getPathBelow(VENDOR_ROOT, join(VENDOR_ROOT, getEntryDir(entry)));
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  const names = new Set();
  for (const file of Object.keys(entry.files)) {
    const name = basename(file);
    if (names.has(name)) throw new Error(`${getEntryDir(entry)}: two listed files share the name ${name}`);
    names.add(name);
    copyFileSync(join(source, file), join(target, name));
    entry.files[file] = sha256(readFileSync(join(target, name)));
  }
}

// a directory no entry names is an old version or a dropped package → removed; a scope directory (@name) is walked
function removeStale(kept, dir, prefix) {
  for (const dirent of readdirSync(dir, { withFileTypes: true })) {
    if (!dirent.isDirectory()) continue;
    const rel = `${prefix}${dirent.name}`;
    if (!prefix && dirent.name.startsWith("@")) {
      removeStale(kept, join(dir, dirent.name), `${rel}/`);
    } else if (!kept.has(rel)) {
      rmSync(getPathBelow(VENDOR_ROOT, join(dir, dirent.name)), { recursive: true });
      console.log(`removed ${rel}`);
    }
  }
}

function main() {
  const sidecar = JSON.parse(readFileSync(SIDECAR, "utf8"));
  // all entries first → a bad one stops the run before any fetch, copy or delete
  for (const entry of sidecar.packages) assertEntryShape(entry);
  const workDir = mkdtempSync(join(tmpdir(), WORK_DIR_PREFIX));
  try {
    for (const entry of sidecar.packages) {
      copyEntry(entry, workDir);
      console.log(`${getEntryDir(entry)}: ${Object.keys(entry.files).length} file(s)`);
    }
  } finally {
    rmSync(getWorkDir(workDir), { recursive: true, force: true });
  }
  removeStale(new Set(sidecar.packages.map(getEntryDir)), VENDOR_ROOT, "");
  writeFileSync(SIDECAR, `${JSON.stringify(sidecar, null, 2)}\n`);
}

main();
