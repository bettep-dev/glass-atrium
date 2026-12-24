// What the vendoring script accepts from its sidecar and where it agrees to delete (scripts/vendor-assets-paths.mjs),
// and that the script itself (scripts/vendor-assets.mjs) refuses a bad sidecar before any fetch. No network is used.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { deleteTempDirectory } from "./lib/remove-dir.js";
import { WORK_DIR_PREFIX, assertEntryShape, getEntryDir, getPathBelow, getWorkDir } from "../scripts/vendor-assets-paths.mjs";

interface SidecarEntry {
  package: unknown;
  version: unknown;
  files: unknown;
}

const HERE = dirname(fileURLToPath(import.meta.url));
const VENDOR_ROOT = resolve(HERE, "..", "public", "assets", "vendor", "npm");
const GOOD: SidecarEntry = { package: "react", version: "18.3.1", files: { "umd/react.production.min.js": "", LICENSE: "" } };

describe("a sidecar entry", () => {
  test("every committed entry has the accepted shape", () => {
    const sidecar = JSON.parse(readFileSync(join(VENDOR_ROOT, "vendor-assets.json"), "utf8")) as { packages: SidecarEntry[] };
    assert.ok(sidecar.packages.length > 0, "the sidecar lists packages");
    for (const entry of sidecar.packages) assert.doesNotThrow(() => assertEntryShape(entry), `${String(entry.package)}@${String(entry.version)}`);
  });

  test("a scoped name and a pre-release version are accepted", () => {
    assert.doesNotThrow(() => assertEntryShape({ ...GOOD, package: "@scope/name", version: "1.2.3-rc.1" }));
  });

  const refused: Array<{ name: string; entry: SidecarEntry; says: RegExp }> = [
    { name: "a package that climbs out of the vendor root", entry: { ...GOOD, package: "../../etc" }, says: /not an npm package name/ },
    { name: "an absolute package", entry: { ...GOOD, package: "/etc/passwd" }, says: /not an npm package name/ },
    { name: "a package with a second path step", entry: { ...GOOD, package: "@scope/name/deeper" }, says: /not an npm package name/ },
    { name: "a package that is not text", entry: { ...GOOD, package: 7 }, says: /not an npm package name/ },
    { name: "a version with a path step", entry: { ...GOOD, version: "1.0.0/../.." }, says: /not one exact version/ },
    { name: "a version range", entry: { ...GOOD, version: "^18.3.1" }, says: /not one exact version/ },
    { name: "a version that is absent", entry: { ...GOOD, version: undefined }, says: /not one exact version/ },
    { name: "no files", entry: { ...GOOD, files: {} }, says: /lists no tarball path/ },
    { name: "files as a list", entry: { ...GOOD, files: ["LICENSE"] }, says: /lists no tarball path/ },
    { name: "a file that climbs out of the tarball", entry: { ...GOOD, files: { "../../outside": "" } }, says: /not a path inside the tarball/ },
    { name: "an absolute file", entry: { ...GOOD, files: { "/etc/hosts": "" } }, says: /not a path inside the tarball/ },
    { name: "a file with an empty step", entry: { ...GOOD, files: { "umd//x.js": "" } }, says: /not a path inside the tarball/ },
  ];
  for (const row of refused) {
    test(`${row.name} is refused`, () => {
      assert.throws(() => assertEntryShape(row.entry), row.says);
    });
  }

  test("the served directory of an accepted entry lies below the vendor root", () => {
    for (const entry of [GOOD, { ...GOOD, package: "@scope/name" }]) {
      assertEntryShape(entry);
      const target = join(VENDOR_ROOT, getEntryDir(entry));
      assert.equal(getPathBelow(VENDOR_ROOT, target), target);
    }
  });
});

describe("a recursive delete", () => {
  const outside = [
    { name: "the root itself", target: VENDOR_ROOT },
    { name: "the root's parent", target: join(VENDOR_ROOT, "..") },
    { name: "a path that climbs out through the root", target: join(VENDOR_ROOT, "react@18.3.1", "..", "..", "..", "index.html") },
    { name: "a sibling whose name starts with the root's", target: `${VENDOR_ROOT}-copy/react@18.3.1` },
    { name: "an empty path", target: "" },
  ];
  for (const row of outside) {
    test(`${row.name} is refused as not below the vendor root`, () => {
      assert.throws(() => getPathBelow(VENDOR_ROOT, row.target), /delete refused/);
    });
  }

  test("the work folder is accepted only as the script's own folder directly under the system temp directory", () => {
    const own = join(tmpdir(), `${WORK_DIR_PREFIX}AbC123`);
    assert.equal(getWorkDir(own), resolve(own));
    for (const other of ["", tmpdir(), join(tmpdir(), "other-AbC123"), join(tmpdir(), `${WORK_DIR_PREFIX}AbC123`, "nested"), join(VENDOR_ROOT, `${WORK_DIR_PREFIX}x`)]) {
      assert.throws(() => getWorkDir(other), /delete refused/, other);
    }
  });
});

describe("the script on a refused sidecar", () => {
  const TREE_PREFIX = "vendor-script-tree-";
  // records its call, then packs one LICENSE the way `npm pack <spec> --json --pack-destination <dir>` answers
  const NPM_STUB = `#!/bin/sh
printf '%s\\n' "$*" >> "$NPM_CALLS"
mkdir "$5/package" && echo text > "$5/package/LICENSE" && tar -czf "$5/packed.tgz" -C "$5" package
printf '[{"filename":"packed.tgz","integrity":"sha512-stub"}]'
`;

  test("a package that climbs out of the vendor root stops the run before any fetch or delete", (t) => {
    const tree = mkdtempSync(join(tmpdir(), TREE_PREFIX));
    t.after(() => deleteTempDirectory(tree, TREE_PREFIX));
    const root = join(tree, "public", "assets", "vendor", "npm");
    const entry = { package: "../../outside", version: "1.0.0", tarball_integrity: "", files: { LICENSE: "" } };
    const marker = join(root, getEntryDir(entry), "marker");
    const npmCalls = join(tree, "npm-calls");
    for (const dir of [root, dirname(marker), join(tree, "scripts"), join(tree, "bin")]) mkdirSync(dir, { recursive: true });
    for (const name of ["vendor-assets.mjs", "vendor-assets-paths.mjs"]) {
      copyFileSync(resolve(HERE, "..", "scripts", name), join(tree, "scripts", name));
    }
    writeFileSync(join(root, "vendor-assets.json"), JSON.stringify({ packages: [entry] }));
    writeFileSync(marker, "kept");
    writeFileSync(join(tree, "bin", "npm"), NPM_STUB, { mode: 0o755 });

    const run = spawnSync(process.execPath, [join(tree, "scripts", "vendor-assets.mjs")], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${join(tree, "bin")}:${process.env.PATH}`, NPM_CALLS: npmCalls },
    });

    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /not an npm package name/);
    assert.equal(existsSync(npmCalls), false, "npm was called");
    assert.equal(existsSync(marker), true, "the folder the package points to was deleted");
  });
});
