// Governance membership surface — checks that the scope/rule documents the compliance matrix names actually exist live.
//
// The point is to emit the "missing file names", not a total: a number badge cannot say what disappeared.
// The expected name set is parsed from the matrix document — deriving it from a directory listing always matches itself and catches nothing.
// If the matrix itself cannot be read, surface that as sourceMissing — no silent absorb.

import { access, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { createTtlCache } from "./ttl-cache.js";

export interface MembershipLogger {
	warn(obj: object, msg?: string): void;
	info(obj: object, msg?: string): void;
}

export interface GovernanceMembership {
	// Atrium-relative paths of documents the matrix names but that are missing live (sorted).
	absent: string[];
	// The source document of the expected name set could not be read — absent cannot be judged then, so it stays empty.
	sourceMissing: boolean;
}

const ATRIUM_ROOT = join(homedir(), ".glass-atrium");
const MATRIX_RELATIVE = join("rules", "glass-atrium", "core-compliance-matrix.md");

// The document-path shape the matrix writes as inline code (`scoped/scope-dev.md` etc.).
const DECLARED_PATH = /`((?:scoped|rules\/glass-atrium|agents)\/[\w.-]+\.md)`/g;

async function exists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

/** Root-parameterised core — the test seam; production always passes the live Atrium root. */
export async function getMembershipAt(
	root: string,
	log: MembershipLogger,
): Promise<GovernanceMembership> {
	const matrixPath = join(root, MATRIX_RELATIVE);
	let matrix: string;
	try {
		matrix = await readFile(matrixPath, "utf8");
	} catch (error) {
		log.warn(
			{ err: error, path: matrixPath },
			"governance membership: matrix read failed",
		);
		return { absent: [], sourceMissing: true };
	}

	const declared = [
		...new Set([...matrix.matchAll(DECLARED_PATH)].map((m) => m[1] as string)),
	].sort();
	const absent: string[] = [];
	for (const relative of declared) {
		if (!(await exists(join(root, relative)))) absent.push(relative);
	}

	log.info(
		{ declared: declared.length, absent },
		"governance membership computed",
	);
	return { absent, sourceMissing: false };
}

// File existence changes rarely while /api/architecture/live is high-frequency → cache with the same 30s TTL as the overlay.
const membershipCache = createTtlCache(30_000, (log: MembershipLogger) =>
	getMembershipAt(ATRIUM_ROOT, log),
);

export function computeGovernanceMembership(
	log: MembershipLogger,
): Promise<GovernanceMembership> {
	return membershipCache.get(log);
}

/** Test seam — clears the membership cache so the next call re-reads the filesystem. */
export function resetGovernanceMembershipCache(): void {
	membershipCache.reset();
}
