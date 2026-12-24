// What scripts/vendor-assets.mjs may read from its sidecar and where it may delete: the shape of one entry, and the
// two checks every recursive delete passes first. Kept apart from the script so the checks run under test without
// the network the script needs.

import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, resolve, sep } from "node:path";

/** Prefix of the script's work folder, made with mkdtemp directly under the system temp directory. */
export const WORK_DIR_PREFIX = "vendor-assets-";

// an npm name, scoped or not: lower case, no path step other than the one scope slash
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
// one exact version: no range, no tag, no path
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * Throws unless the entry names a package, an exact version and tarball paths that stay inside the tarball.
 * The served directory, the tarball spec and every copy source are built from these three, so a value with a
 * path step in it would point the copy or the delete somewhere else.
 * @param entry - one element of the sidecar's `packages`
 */
export function assertEntryShape(entry) {
  const label = `vendor-assets.json entry ${JSON.stringify(entry?.package)}@${JSON.stringify(entry?.version)}`;
  if (typeof entry?.package !== "string" || !PACKAGE_NAME.test(entry.package)) throw new Error(`${label}: package is not an npm package name`);
  if (typeof entry.version !== "string" || !EXACT_VERSION.test(entry.version)) throw new Error(`${label}: version is not one exact version`);
  if (entry.files === null || typeof entry.files !== "object" || Array.isArray(entry.files) || Object.keys(entry.files).length === 0) {
    throw new Error(`${label}: files lists no tarball path`);
  }
  for (const file of Object.keys(entry.files)) {
    const steps = file.split("/");
    if (file === "" || isAbsolute(file) || file.includes("\\") || steps.some((step) => step === "" || step === "." || step === "..")) {
      throw new Error(`${label}: ${JSON.stringify(file)} is not a path inside the tarball`);
    }
  }
}

/** Served directory of one entry, relative to the vendor root. */
export function getEntryDir(entry) {
  return `${entry.package}@${entry.version}`;
}

/**
 * The resolved `target`, after checking that it lies below `root` and is not `root` itself.
 * @param root - the directory the delete must stay under
 * @param target - the path about to be deleted
 */
export function getPathBelow(root, target) {
  const resolvedRoot = resolve(root);
  const resolved = resolve(target);
  if (target === "" || !resolved.startsWith(`${resolvedRoot}${sep}`)) {
    throw new Error(`delete refused for ${JSON.stringify(target)}: not below ${resolvedRoot}`);
  }
  return resolved;
}

/**
 * The resolved work folder, after checking that it is a `vendor-assets-` folder directly under the system temp directory.
 * @param workDir - the folder mkdtemp returned
 */
export function getWorkDir(workDir) {
  const resolved = resolve(workDir);
  if (workDir === "" || dirname(resolved) !== resolve(tmpdir()) || !basename(resolved).startsWith(WORK_DIR_PREFIX)) {
    throw new Error(`delete refused for ${JSON.stringify(workDir)}: not a ${WORK_DIR_PREFIX} folder directly under ${tmpdir()}`);
  }
  return resolved;
}
